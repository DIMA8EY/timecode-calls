(function () {
  "use strict";
  var API = "/api/partner/academy", status = document.getElementById("academy-status"), root = document.getElementById("academy-content");
  var state = { overview: null, course: null, knowledge: null, route: "overview", moduleId: null, lessonId: null, quiz: null, assignmentId: null, exam: null, trainer: null, scenarios: [], capabilities: null, recorder: null, media: null, audioContext: null, analyserFrame: 0, recordTimer: 0, recordStart: 0, chunks: [] };
  function node(tag, value, cls) { var n = document.createElement(tag); if (value != null) n.textContent = String(value); if (cls) n.className = cls; return n; }
  function btn(label, fn, cls) { var b = node("button", label, "academy-btn" + (cls ? " " + cls : "")); b.type = "button"; b.addEventListener("click", fn); return b; }
  function link(label, href, cls) { var a = node("a", label, "academy-btn" + (cls ? " " + cls : "")); a.href = href; return a; }
  function card(title, body) { var c = node("article", null, "academy-card"); if (title) c.append(node("h3", title)); if (body) c.append(node("p", body)); return c; }
  function setStatus(message, bad) { status.hidden = !message; status.textContent = message || ""; status.className = "academy-status" + (bad ? " academy-error" : ""); }
  function setBusy(message) { setStatus(message || "Обрабатываем…", false); }
  function money(n) { return new Intl.NumberFormat("ru-RU").format(Number(n) || 0) + " ₽"; }
  function api(path, payload, method, raw) {
    var options = { method: method || (payload ? "POST" : "GET"), credentials: "same-origin", headers: { "X-Requested-With": "moment" } };
    if (payload && !raw) { options.headers["Content-Type"] = "application/json"; options.body = JSON.stringify(payload); }
    if (raw) { options.headers["Content-Type"] = "application/octet-stream"; options.body = payload; }
    return fetch(API + path, options).then(function (res) {
      var type = res.headers.get("content-type") || "";
      if (type.indexOf("application/json") >= 0) return res.json().then(function (data) { if (!res.ok) throw Error(data.error || "Не удалось выполнить запрос"); return data; });
      if (!res.ok) throw Error("Не удалось выполнить запрос");
      return res;
    });
  }
  function authError(err) {
    if (/Войдите|недоступен|401/i.test(err.message)) {
      root.hidden = false; root.replaceChildren(); setStatus("");
      var panel = node("section", null, "academy-hero"); panel.append(node("span", "Timecode Academy", "academy-kicker"), node("h2", "Войдите через кабинет партнёра"), node("p", "Академия доступна в вашем партнёрском кабинете. Откройте кабинет и войдите по одноразовой ссылке из письма."), link("Открыть кабинет партнёра", "/partner")); root.appendChild(panel); return true;
    }
    return false;
  }
  function showError(err) { setStatus(err && err.message ? err.message : "Что-то пошло не так. Повторите попытку.", true); }
  function initTheme() {
    var theme = "dark"; try { theme = localStorage.getItem("moment-theme") || "dark"; } catch (_) {}
    document.documentElement.setAttribute("data-theme", theme === "light" ? "light" : "dark");
    var button = document.getElementById("theme-toggle"), label = document.getElementById("theme-label");
    function syncThemeLabel() { var dark = document.documentElement.getAttribute("data-theme") === "dark", text = dark ? "Светлая тема" : "Тёмная тема", action = dark ? "Включить светлую тему" : "Включить тёмную тему"; label.textContent = text; button.setAttribute("aria-label", action); button.setAttribute("title", action); }
    syncThemeLabel();
    button.addEventListener("click", function () { var next = document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light"; document.documentElement.setAttribute("data-theme", next); try { localStorage.setItem("moment-theme", next); } catch (_) {} syncThemeLabel(); });
  }
  function header(title, subtitle, kicker) { var h = node("header", null, "academy-heading"); if (kicker !== false) h.append(node("span", "АКАДЕМИЯ ПАРТНЁРОВ", "academy-kicker")); h.append(node("h2", title)); if (subtitle) h.append(node("p", subtitle)); return h; }
  function footer() {}
  function setRoute(route, push) {
    state.route = route; state.lessonId = null; stopRecording(false);
    if (push && location.hash !== "#" + route) history.pushState({ academy: route }, "", "#" + route);
    document.querySelectorAll(".academy-nav a[data-route]").forEach(function (a) { if (a.dataset.route === route) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); });
    render(); window.scrollTo(0, 0);
  }
  function routeFromHash() { var route = location.hash.replace(/^#/, ""); return ["overview", "program", "knowledge", "assignments", "trainer", "exam", "achievements", "certificate"].indexOf(route) >= 0 ? route : "overview"; }
  function setView(view) { root.replaceChildren(view); root.hidden = false; setStatus(""); }
  function moduleStatus(id) { return state.overview.modules.find(function (m) { return m.id === id; }) || null; }
  function contentModule(id) { return state.course.modules.find(function (m) { return m.id === id; }) || null; }
  function allLessons() { return state.course.modules.reduce(function (a, m) { return a.concat(m.lessons); }, []); }

  function render() {
    if (!state.course || !state.overview) return;
    if (state.route === "overview") renderOverview();
    else if (state.route === "program") renderProgram();
    else if (state.route === "knowledge") renderKnowledge();
    else if (state.route === "assignments") renderAssignments();
    else if (state.route === "trainer") renderTrainer();
    else if (state.route === "exam") renderExam();
    else if (state.route === "achievements") renderAchievements();
    else if (state.route === "certificate") renderCertificate();
  }

  function renderOverview() {
    var v = node("section", null, "academy-view");
    var hero = node("div", null, "academy-hero");
    hero.append(node("span", "Timecode Academy", "academy-kicker"), node("h2", "Научись привлекать B2B-клиентов и развивай навыки переговоров"), node("p", "Семь коротких модулей: продукт, поиск компаний, деловое общение и передача лида. Иди в удобном порядке, возвращайся к урокам с любого устройства."));
    var actions = node("div", null, "academy-hero-actions");
    var next = allLessons().find(function (l) { return !state.overview.modules.some(function (m) { return m.id === l.id.slice(0, 3) && m.completed; }) && !isLessonDone(l.id); }) || allLessons()[0];
    actions.append(btn("Продолжить обучение", function () { openLesson(next.id); }), btn("Открыть программу", function () { setRoute("program", true); }, "secondary")); hero.append(actions); v.append(hero);
    v.append(header("Ваш прогресс", "Результаты обучения сохраняются в партнёрском кабинете и доступны после повторного входа."));
    var stats = node("div", null, "academy-stats");
    [["Уроки", state.overview.progress.completedLessons + " / 30"], ["Программа", state.overview.progress.modulesCompleted + " / 7 модулей"], ["Достижения", earnedCount() + " / 12"], ["Сертификат", state.overview.certification.certificate ? "Получен" : "Пока нет"]].forEach(function (item, i) {
      var c = node("div", null, "academy-stat"); c.append(node("span", item[0]), node("strong", item[1])); if (i === 0) { var bar = node("div", null, "academy-progress"), fill = node("i"); fill.style.width = state.overview.progress.percent + "%"; bar.append(fill); c.append(bar); } stats.append(c);
    }); v.append(stats);
    v.append(sectionHead("Модули программы", "7 модулей · около 120 минут учебных материалов"));
    var grid = node("div", null, "academy-grid"); state.course.modules.forEach(function (m) { grid.append(moduleCard(m)); }); v.append(grid);
    var noteDismissed = false; try { noteDismissed = localStorage.getItem("timecode-academy-commercial-notice-dismissed") === "1"; } catch (_) {}
    if (!noteDismissed) {
      var note = node("div", null, "academy-notice academy-notice-dismissible"), copy = node("div", null, "academy-notice-copy");
      copy.append(node("strong", "Коммерческие инструменты доступны независимо от обучения."), document.createTextNode(" Ставки, начисления, выплаты и реферальный кабинет Академия не меняет."));
      var closeNote = node("button", "×", "academy-notice-close"); closeNote.type = "button"; closeNote.setAttribute("aria-label", "Закрыть уведомление"); closeNote.title = "Закрыть уведомление";
      closeNote.addEventListener("click", function () { note.remove(); try { localStorage.setItem("timecode-academy-commercial-notice-dismissed", "1"); } catch (_) {} });
      note.append(copy, closeNote); v.append(note);
    }
    footer(v); setView(v);
  }
  function earnedCount() { return state.overview.achievements.filter(function (a) { return a.earned; }).length; }
  function isLessonDone(id) { return Array.isArray(state.overview.completedLessonIds) && state.overview.completedLessonIds.indexOf(id) >= 0; }
  function moduleDisplayTitle(m) { return m.id === "m01" ? "Знакомство с Таймкодом" : m.title; }
  function moduleCardTitle(m) { return ({m01:"Влюбись в продукт",m02:"Кто наш клиент?",m03:"Как найти клиентов?",m04:"Как начать разговор?",m05:"Что ответить на возражения?",m06:"Как получить вознаграждение?",m07:"Финальная проверка"})[m.id] || moduleDisplayTitle(m); }
  function moduleCard(m) {
    var status = moduleStatus(m.id), c = node("article", null, "academy-module");
    var top = node("div", null, "academy-module-top"); top.append(node("span", m.id.toUpperCase(), "academy-module-id"), node("span", (status && status.completed ? "Завершён" : status && status.lessonsCompleted ? "В процессе" : "Не начат"), "academy-pill" + (status && status.completed ? " done" : ""))); c.append(top);
    c.append(node("h3", moduleCardTitle(m)), node("p", (status ? status.lessonsCompleted : 0) + " из " + m.lessons.length + " уроков · " + m.target_minutes + " минут" + (m.id === "m07" ? " · добровольно, для сертификата" : ""))); c.append(btn("Открыть модуль", function () { state.moduleId = m.id; state.lessonId = null; setRoute("program", true); renderProgram(); }, "secondary small")); return c;
  }
  function sectionHead(title, text) { var x = node("div", null, "academy-section-head"); x.append(node("h3", title), node("span", text)); return x; }

  function renderProgram() {
    var v = node("section", null, "academy-view"); v.append(header("Программа обучения", "Все семь модулей открыты сразу. Выбирай тему и переходи между уроками в любом порядке."));
    var certNoticeDismissed = false; try { certNoticeDismissed = localStorage.getItem("timecode-academy-cert-notice-dismissed-v1") === "1"; } catch (_) {}
    if (!certNoticeDismissed) {
      var notice = node("div", null, "academy-notice academy-notice-dismissible"), noticeCopy = node("div", "Сертификационные требования относятся только к добровольному сертификату. Они не влияют на коммерческий статус партнёра.", "academy-notice-copy");
      var closeNotice = node("button", "×", "academy-notice-close"); closeNotice.type = "button"; closeNotice.setAttribute("aria-label", "Закрыть уведомление"); closeNotice.title = "Закрыть уведомление";
      closeNotice.addEventListener("click", function () { notice.remove(); try { localStorage.setItem("timecode-academy-cert-notice-dismissed-v1", "1"); } catch (_) {} });
      notice.setAttribute("role", "note"); notice.append(noticeCopy, closeNotice); v.append(notice);
    }
    if (state.lessonId) { v.append(renderLesson(state.lessonId)); footer(v); setView(v); return; }
    state.course.modules.forEach(function (m) {
      var status = moduleStatus(m.id), panel = node("section", null, "academy-panel");
      panel.append(sectionHead(moduleDisplayTitle(m), (status ? status.lessonsCompleted : 0) + " / " + m.lessons.length + " уроков"));
      var list = node("div", null, "academy-list"); m.lessons.forEach(function (l, i) {
        var row = node("div", null, "academy-lesson-row"); row.append(node("span", String(i + 1).padStart(2, "0"), "academy-lesson-number"));
        var info = node("div"); info.append(node("strong", l.title), node("small", l.target_minutes + " мин.")); row.append(info);
        var action = btn(isLessonDone(l.id) ? "Открыть" : "Начать", function () { openLesson(l.id); }, "secondary small"); row.append(action); list.append(row);
      }); panel.append(list);
      if (m.id !== "m07") panel.append(btn(status && status.quizPassed ? "Повторить учебный тест" : "Пройти учебный тест · 10 вопросов", function () { startStudyQuiz(m.id); }, "small academy-quiz-launch"));
      v.append(panel);
    }); footer(v); setView(v);
  }
  function openLesson(id) { state.lessonId = id; state.moduleId = id.slice(0, 3); setRoute("program", true); state.lessonId = id; renderProgram(); }
  function renderLesson(id) {
    var data = state.course.modules.reduce(function (found, m) { return found || m.lessons.find(function (l) { return l.id === id; }); }, null);
    if (!data) return node("p", "Урок не найден.");
    var box = node("article", null, "academy-body");
    var top = node("div", null, "academy-row-actions"); top.append(btn("← К программе", function () { state.lessonId = null; renderProgram(); }, "secondary small"), node("span", data.target_minutes + " минут", "academy-pill")); box.append(top);
    box.append(node("h2", data.title)); renderSafeText(box, data.body); renderInteraction(box, data);
    var done = isLessonDone(id); var completeBtn = btn(done ? "Урок завершён" : "Отметить урок завершённым", function () {
      completeBtn.disabled = true; api("/lessons/" + encodeURIComponent(id) + "/complete", {}, "POST").then(function (o) { state.overview = o; state._lessonsDone = state._lessonsDone || {}; state._lessonsDone[id] = true; renderProgram(); }).catch(function (e) { showInline(box, e.message, true); completeBtn.disabled = false; });
    }, done ? "secondary" : ""); completeBtn.disabled = done; var completeActions = node("div", null, "academy-row-actions academy-lesson-complete"); completeActions.append(completeBtn); box.append(completeActions);
    var all = allLessons(), idx = all.findIndex(function (x) { return x.id === id; }), nav = node("div", null, "academy-row-actions academy-lesson-nav");
    if (idx > 0) nav.append(btn("← Предыдущий", function () { openLesson(all[idx - 1].id); }, "secondary small")); if (idx < all.length - 1) nav.append(btn("Следующий урок →", function () { openLesson(all[idx + 1].id); }, "secondary small")); box.append(nav);
    return box;
  }
  function renderSafeText(parent, text) {
    String(text || "").split(/\n\s*\n/).forEach(function (block) {
      var lines = block.split(/\n/).filter(Boolean); if (!lines.length) return;
      if (lines.every(function (line) { return /^\s*[-*]\s+/.test(line); })) { var ul = node("ul"); lines.forEach(function (line) { ul.append(node("li", line.replace(/^\s*[-*]\s+/, ""))); }); parent.append(ul); }
      else if (lines.every(function (line) { return /^\s*\d+[.)]\s+/.test(line); })) { var ol = node("ol"); lines.forEach(function (line) { ol.append(node("li", line.replace(/^\s*\d+[.)]\s+/, ""))); }); parent.append(ol); }
      else if (/^#{1,4}\s/.test(lines[0])) { var level = Math.min(4, lines[0].match(/^#+/)[0].length + 1); parent.append(node("h" + level, lines.join(" ").replace(/^#{1,4}\s/, ""))); }
      else parent.append(node("p", lines.join(" ")));
    });
  }
  function showInline(parent, message, bad) { var m = node("div", message, "academy-feedback" + (bad ? " bad" : "")); parent.append(m); }
  function renderSingleChoice(wrap, lessonId, question, options) {
    if (question) wrap.append(node("p", question)); var list = node("div", null, "academy-options"), radios = [];
    (options || []).forEach(function (option, i) { var label = node("label", null, "academy-option"), radio = document.createElement("input"); radio.type = "radio"; radio.name = "choice-" + lessonId; radio.value = i; label.append(radio, document.createTextNode(String(option))); list.append(label); radios.push(radio); }); wrap.append(list);
    var check = btn("Проверить ответ", function () { var selected = radios.findIndex(function (r) { return r.checked; }); if (selected < 0) return showInline(wrap, "Выберите вариант ответа.", true); check.disabled = true; api("/interactive/answer", { lessonId: lessonId, selectedIndex: selected }).then(function (r) { showInline(wrap, (r.correct ? "Верно. " : "Пока нет. ") + r.feedback, !r.correct); }).catch(function (e) { showInline(wrap, e.message, true); }).finally(function () { check.disabled = false; }); }); wrap.append(check);
  }
  function renderInteraction(parent, lesson) {
    var it = lesson.interaction || {}, wrap = node("section", null, "academy-interaction");
    if (!it.type) return;
    wrap.append(node("h3", interactionTitle(it.type)));
    if (it.type === "single_select") {
      renderSingleChoice(wrap, lesson.id, it.question, it.options);
    } else if (it.type === "example_metrics") {
      var values = it.values || {}; wrap.append(node("p", values.managers + " менеджеров × " + values.calls_per_manager + " звонков × " + values.minutes_per_call + " минут = " + values.recordings_hours + " часов аудио в день. Это условная учебная модель."));
    } else if (it.type === "example_report") {
      wrap.append(node("p", "Вымышленный учебный отчёт: " + Number(it.score || 0) + " из 100.")); (it.checks || []).forEach(function (yes, i) { wrap.append(node("p", "Критерий " + (i + 1) + ": " + (yes ? "выполнен" : "не выполнен"))); });
    } else if (it.type === "trial_calculator") {
      var avg = inputNumber("Средняя длительность одного звонка, минут", 5, 0.1, 1000), avgInput = avg.querySelector("input"), calc = btn("Посчитать пример", function () { var n = Number(avgInput.value); if (!Number.isFinite(n) || n <= 0) return showInline(wrap, "Введите среднюю длительность больше нуля.", true); showInline(wrap, "В 100 минут помещается до " + Math.floor(100 / n) + " полных звонков длительностью около " + n + " минут. Звонки и тренажёр расходуют общий лимит.", false); }); wrap.append(avg, calc);
    } else if (it.type === "lead_score") {
      var names = [["sales_team","Есть отдел продаж"],["regular_calls","Регулярные звонки"],["recordings","Записи звонков"],["responsible_manager","Известен руководитель"],["quality_control_need","Есть подтверждённая задача контроля"]], fields = {};
      names.forEach(function (item) { var label = node("label", null, "academy-label"), select = document.createElement("select"); select.className = "academy-field"; [["unknown","Неизвестно"],["true","Да"],["false","Нет"]].forEach(function (o) { var option = node("option", o[1]); option.value = o[0]; select.append(option); }); label.append(node("span", item[1]), select); wrap.append(label); fields[item[0]] = select; });
      wrap.append(btn("Оценить по известным признакам", function () { var signals = {}; Object.keys(fields).forEach(function (key) { signals[key] = fields[key].value === "unknown" ? null : fields[key].value === "true"; }); api("/calculator/lead-score", { signals: signals }).then(function (result) { showInline(wrap, result.priority + " · " + result.score + " баллов · неизвестных признаков: " + result.unknown.length + ". " + result.note, false); }).catch(function (e) { showInline(wrap, e.message, true); }); }));
    } else if (it.type === "script_refs" || it.type === "objection_refs") {
      var source = it.type === "script_refs" ? state.knowledge.scripts : state.knowledge.objections, wanted = it.ids || [];
      var category = it.type === "script_refs" ? "scripts" : "objections";
      wanted.forEach(function (id) { var item = (source || []).find(function (x) { return x.id === id; }); if (item) appendKnowledgeItem(wrap, item, category); });
    } else if (it.type === "checklist") {
      (it.items || []).forEach(function (value) { var label = node("label", null, "academy-option"), box = document.createElement("input"); box.type = "checkbox"; label.append(box, document.createTextNode(String(value))); wrap.append(label); });
    } else if (it.type === "template_ref") {
      var key = String(it.reference || "").split("#")[1], data = state.knowledge[key]; renderKnowledgeValue(wrap, data);
    } else if (it.type === "assignment" || it.type === "assignment_and_trainer") {
      (it.assignment_ids || []).forEach(function (id) { wrap.append(btn("Открыть задание " + id.toUpperCase(), function () { state.assignmentId = id; setRoute("assignments", true); }, "small")); });
      (it.scenario_ids || []).forEach(function (id) { wrap.append(btn("Открыть учебную симуляцию " + id.toUpperCase(), function () { setRoute("trainer", true); }, "secondary small")); });
      if (it.situation) renderSingleChoice(wrap, lesson.id, it.situation.question, it.situation.options);
    } else if (it.type === "commission_calculator_and_assignment") {
      renderCommissionCalc(wrap); (it.assignment_ids || []).forEach(function (id) { wrap.append(btn("Открыть задание " + id.toUpperCase(), function () { state.assignmentId = id; setRoute("assignments", true); }, "secondary small")); });
    } else if (it.type === "exam_theory" || it.type === "exam_practice") {
      wrap.append(node("p", it.type === "exam_theory" ? "Теория: 10 вопросов, ответы проверяются сервером." : "Практика: учебный кейс и четыре письменных ответа. Жёсткого таймера нет."), btn("Перейти к аттестации", function () { setRoute("exam", true); }));
    } else { wrap.append(node("p", "Для этого блока исходный материал доступен в базе знаний.")); }
    parent.append(wrap);
  }
  function interactionTitle(type) { return ({ example_metrics:"Учебная модель", example_report:"Разбор вымышленного отчёта", single_select:"Проверь себя", trial_calculator:"Калькулятор пробного объёма", lead_score:"Квалификация компании", script_refs:"Скрипты по теме", objection_refs:"Возражения по теме", checklist:"Чек-лист", template_ref:"Шаблон", assignment:"Практическое задание", assignment_and_trainer:"Практика и симуляция", commission_calculator_and_assignment:"Калькулятор комиссии", exam_theory:"Теоретическая часть", exam_practice:"Практический кейс" })[type] || "Интерактивный блок"; }
  function inputNumber(labelText, value, min, max) { var label = node("label", null, "academy-label"), input = document.createElement("input"); input.className = "academy-field"; input.type = "number"; input.min = min; input.max = max; input.step = "any"; input.value = value; label.append(node("span", labelText), input); return label; }

  function startStudyQuiz(moduleId) {
    setBusy("Подготавливаем учебный тест…"); api("/quiz/start", { moduleId: moduleId }).then(function (quiz) { state.quiz = quiz; renderStudyQuiz(); }).catch(showError);
  }
  function renderStudyQuiz(result) {
    if (result) { state.quiz.result = result; }
    var v = node("section", null, "academy-view"); v.append(header("Учебный тест", "10 вопросов · целевой результат для сертификата — 90%. Повторные попытки доступны."));
    if (state.quiz.result) {
      var r = state.quiz.result; var panel = node("div", null, "academy-panel"); panel.append(node("h3", (r.passed ? "Тест пройден" : "Попробуй ещё раз") + " · " + r.score + "%"), node("p", r.correct + " правильных ответов из " + r.count));
      (r.review || []).forEach(function (item) { var q = node("section", null, "academy-quiz-question"); q.append(node("strong", item.question)); q.append(node("p", item.explanation)); q.append(node("span", item.correct ? "Верно" : "Нужно повторить", "academy-answer" + (item.correct ? "" : " wrong"))); panel.append(q); });
      panel.append(btn("Вернуться к программе", function () { state.quiz = null; setRoute("program", true); })); v.append(panel); setView(v); return;
    }
    var form = node("form", null, "academy-panel"), map = {};
    state.quiz.questions.forEach(function (q, qi) { var field = document.createElement("fieldset"); field.className = "academy-quiz-question"; var legend = node("legend", (qi + 1) + ". " + q.question); field.append(legend); var choices = node("div", null, "academy-options"); q.options.forEach(function (o) { var label = node("label", null, "academy-option"), input = document.createElement("input"); input.type = "radio"; input.name = q.id; input.value = o.id; label.append(input, document.createTextNode(o.text)); choices.append(label); }); field.append(choices); form.append(field); map[q.id] = true; });
    var feedback = node("p", "", "academy-feedback"); var submit = btn("Проверить тест", function () { var answers = {}, missing = false; state.quiz.questions.forEach(function (q) { var chosen = form.querySelector('input[name="' + q.id + '"]:checked'); if (!chosen) missing = true; else answers[q.id] = chosen.value; }); if (missing) { feedback.textContent = "Ответь на все вопросы."; feedback.className = "academy-feedback bad"; return; } submit.disabled = true; api("/quiz/" + state.quiz.attemptId + "/submit", { answers: answers }).then(function (r) { state.overview = null; return refreshOverview().then(function () { renderStudyQuiz(r); }); }).catch(function (e) { feedback.textContent = e.message; feedback.className = "academy-feedback bad"; submit.disabled = false; }); }); form.append(feedback, submit); v.append(form); setView(v);
  }

  function renderCommissionCalc(parent) {
    var amounts = node("input"); amounts.className = "academy-field"; amounts.type = "text"; amounts.inputMode = "numeric"; amounts.value = "30000, 30000, 30000"; amounts.setAttribute("aria-label", "Суммы оплат через запятую");
    var rate = document.createElement("select"); rate.className = "academy-field"; [20,25,30].forEach(function (n) { var o = node("option", n + "%"); o.value = n; if (n === 25) o.selected = true; rate.append(o); });
    var label = node("label", "Суммы гипотетических оплат, ₽ (через запятую)", "academy-label"); label.append(amounts); var rateLabel = node("label", "Прямая ставка", "academy-label"); rateLabel.append(rate); var result = node("div", "Расчёт до налогов, без обещания дохода.", "academy-feedback");
    var run = btn("Рассчитать", function () { var values = amounts.value.split(/[;,\s]+/).filter(Boolean).map(Number); api("/calculator/commission", { payments: values, rate: Number(rate.value) }).then(function (r) { result.textContent = "Сумма оплат " + money(r.payments) + " · партнёру " + money(r.direct) + " (" + r.directRate + "%) · пригласившему " + money(r.inviter) + " (" + r.inviterRate + "% сверху). Итого дополнительный расход Timecode: " + money(r.total) + "."; result.className = "academy-feedback good"; }).catch(function (e) { result.textContent = e.message; result.className = "academy-feedback bad"; }); });
    parent.append(label, rateLabel, run, result);
  }

  function renderKnowledge() {
    var v = node("section", null, "academy-view"); v.append(header("База знаний", "Скрипты, примеры компаний, ответы на возражения, словарь, шаблоны и план на первую неделю."));
    var categories = [{key:"company_examples",label:"Компании"},{key:"scripts",label:"Скрипты"},{key:"objections",label:"Возражения"},{key:"dictionary",label:"Словарь"},{key:"templates",label:"Шаблоны"},{key:"playbook",label:"План работы"},{key:"week_plan",label:"7 дней"},{key:"commission_examples",label:"Комиссии"},{key:"trial_dialogues",label:"Диалоги"},{key:"honesty_memo",label:"Честные обещания"},{key:"precall_checklist",label:"Чек-лист"},{key:"feedback_templates",label:"Обратная связь"}];
    var bar = node("div", null, "academy-kb-search"), search = document.createElement("input"); search.type = "search"; search.placeholder = "Найти в материалах…"; search.className = "academy-field"; search.setAttribute("aria-label", "Поиск в базе знаний"); var filter = node("button", "Найти", "academy-btn secondary"); bar.append(search, filter); v.append(bar);
    var tags = node("div", null, "academy-tags"), list = node("div", null, "academy-kb-grid"), selected = "company_examples";
    function renderCategory() { tags.querySelectorAll("button").forEach(function (b) { b.setAttribute("aria-pressed", b.dataset.key === selected ? "true" : "false"); }); list.replaceChildren(); var q = search.value.trim().toLocaleLowerCase("ru-RU"); var entries = categoryItems(selected).filter(function (x) { return !q || JSON.stringify(x).toLocaleLowerCase("ru-RU").includes(q); }); if (!entries.length) list.append(node("p", "По этому запросу ничего не найдено.", "academy-empty")); entries.forEach(function (item, i) { appendKnowledgeItem(list, item, selected, i); }); }
    categories.forEach(function (c) { var b = node("button", c.label, "academy-tag"); b.type = "button"; b.dataset.key = c.key; b.setAttribute("aria-pressed", "false"); b.addEventListener("click", function () { selected = c.key; renderCategory(); }); tags.append(b); });
    filter.addEventListener("click", renderCategory); search.addEventListener("input", renderCategory); v.append(tags, list); renderCategory(); footer(v); setView(v);
  }
  function categoryItems(key) {
    var k = state.knowledge;
    if (key === "templates") return [{title:"Карточка потенциального клиента",body:k.lead_template},{title:"Передача лида основателю",body:k.handoff_template}];
    if (key === "playbook") return [k.playbook];
    if (key === "honesty_memo") return [{title:"Памятка честных обещаний",body:k.honesty_memo}];
    if (key === "precall_checklist") return [{title:"Чек-лист перед контактом",body:k.precall_checklist}];
    if (key === "feedback_templates") return [k.feedback_templates];
    if (key === "week_plan") return (k.week_plan || []).concat([{title:"Примечание",text:k.week_plan_note}]);
    var value = k[key]; return Array.isArray(value) ? value : value == null ? [] : [value];
  }
  function kbField(parent, label, value, cls) { if (value == null || value === "") return; var field = node("div", null, "academy-kb-field" + (cls ? " " + cls : "")); field.append(node("span", label), node("p", value)); parent.append(field); }
  function kbCopy(parent, text, label) { if (!text) return; var copy = btn(label || "Скопировать", function () { navigator.clipboard.writeText(text).then(function () { copy.textContent = "Скопировано"; setTimeout(function () { copy.textContent = label || "Скопировать"; }, 1400); }).catch(function () { window.prompt("Скопируйте текст", text); }); }, "secondary small academy-copy"); parent.append(copy); }
  function appendKnowledgeItem(parent, item, category, index) {
    var c = node("article", null, "academy-kb-card"), content = node("div", null, "academy-kb-card-content"), copyText = "";
    function title(value, badge) { var head = node("div", null, "academy-kb-card-head"); head.append(node("h3", value || "Материал")); if (badge) head.append(node("span", badge, "academy-kb-badge")); c.append(head); }
    if (category === "company_examples") {
      title(item.description, "Учебный пример");
      kbField(content, "Потенциал", String(item.priority || "").replace("Высокий потенциальный", "Высокий"), "academy-kb-highlight");
      kbField(content, "Почему подходит", item.reason);
      copyText = item.description || "";
    } else if (category === "scripts") {
      title("Разговор: " + (item.channel || "с клиентом"));
      kbField(content, "Можно сказать", item.good, "academy-kb-positive");
      kbField(content, "Избегай такой формулировки", item.bad, "academy-kb-caution");
      kbField(content, "Почему это работает", item.explanation);
      kbField(content, "Следующий шаг", item.next_action);
      copyText = item.good || "";
    } else if (category === "objections") {
      title(item.objection, "Возражение");
      kbField(content, "Что может стоять за ответом", item.possible_reason);
      kbField(content, "Ответ в разговоре", item.phone_reply || item.chat_reply, "academy-kb-positive");
      if (item.phone_reply && item.chat_reply) kbField(content, "Ответ в переписке", item.chat_reply);
      kbField(content, "Что делать дальше", item.next_action);
      kbField(content, "Не делай так", item.avoid, "academy-kb-caution");
      copyText = item.phone_reply || item.chat_reply || "";
    } else if (category === "dictionary") {
      title(item.term);
      kbField(content, "Простыми словами", item.definition);
      copyText = [item.term, item.definition].filter(Boolean).join(" — ");
    } else if (category === "trial_dialogues") {
      title(item.title, "Пример диалога");
      (item.turns || []).forEach(function (turn) { var line = node("div", null, "academy-kb-turn"); line.append(node("strong", turn.role), node("p", turn.text)); content.append(line); });
      copyText = (item.turns || []).map(function (turn) { return turn.role + ": " + turn.text; }).join("\n");
    } else if (category === "commission_examples") {
      var total = (item.payments_rub || []).reduce(function (sum, n) { return sum + Number(n || 0); }, 0);
      title(item.label || "Оплата " + money(total), "Пример");
      kbField(content, "Ваш уровень", item.tier);
      kbField(content, "Ваша ставка", Number(item.direct_rate) + "%");
      kbField(content, "Ваше вознаграждение", money(item.direct_rub), "academy-kb-highlight");
      copyText = (item.label || "Оплата: " + money(total)) + "\nУровень: " + item.tier + "\nСтавка: " + item.direct_rate + "%\nВаше вознаграждение: " + money(item.direct_rub);
    } else if (category === "week_plan") {
      if (item.day) {
        title("День " + item.day + " · " + (item.goal || "План работы"));
        kbField(content, "Тема", item.theory);
        kbField(content, "Ориентир", item.expected);
        kbField(content, "Проверь себя", item.check);
        kbField(content, "Поддержка", item.mentor_action);
      } else { title(item.title || "Важно на первой неделе", "Ориентир"); kbField(content, "Важно", item.text); }
      copyText = [item.goal, item.theory, item.expected, item.check].filter(Boolean).join("\n");
      if (item.text) copyText = item.text;
    } else if (category === "templates" || category === "precall_checklist") {
      var rows = Array.isArray(item.body) ? item.body : (Array.isArray(item) ? item : []);
      title(item.title || (category === "precall_checklist" ? "Перед разговором" : "Шаблон"), category === "precall_checklist" ? "Чек-лист" : "Шаблон");
      var ul = node("ul", null, "academy-kb-checklist"); rows.forEach(function (row) { ul.append(node("li", row)); }); content.append(ul);
      copyText = rows.join("\n");
    } else if (category === "playbook") {
      title("Коротко о работе партнёра");
      [["Продукт",item.product],["Кому подходит",item.target],["Как начать разговор",item.interest],["Передача клиента",item.handoff],["Важно",item.forbidden]].forEach(function (row) { kbField(content, row[0], row[1]); });
      copyText = [["Продукт",item.product],["Кому подходит",item.target],["Как начать разговор",item.interest],["Передача клиента",item.handoff]].map(function (row) { return row.join(": "); }).join("\n");
    } else if (category === "feedback_templates") {
      title("Шаблоны обратной связи");
      [["Успешная проверка",item.pass],["Что улучшить",item.fail],["Техническая ошибка",item.technical]].forEach(function (row) { kbField(content, row[0], row[1]); });
      copyText = [item.pass,item.fail,item.technical].filter(Boolean).join("\n\n");
    } else if (category === "honesty_memo") {
      title("Памятка честных обещаний", "Рекомендации");
      var memo = typeof item === "string" ? item : item.body;
      kbField(content, "", memo);
      copyText = memo || "";
    } else {
      title(item.title || (typeof item === "string" ? item : "Материал"));
      if (typeof item === "string") kbField(content, "", item);
      else if (item && item.body) kbField(content, "", Array.isArray(item.body) ? item.body.join("\n") : item.body);
      else if (item && item.text) kbField(content, "", item.text);
      copyText = typeof item === "string" ? item : Array.isArray(item && item.body) ? item.body.join("\n") : item && (item.body || item.text) || "";
    }
    c.append(content); kbCopy(c, copyText, category === "scripts" ? "Скопировать фразу" : "Скопировать"); parent.append(c);
  }
  function renderKnowledgeValue(parent, value) { if (value == null) return; if (Array.isArray(value)) value.forEach(function (x, i) { appendKnowledgeItem(parent, x, "", i); }); else appendKnowledgeItem(parent, value, "", 0); }

  function renderAssignments() {
    var v = node("section", null, "academy-view"); v.append(header("Практические задания", "Шесть заданий помогают закрепить темы. Они нужны только для добровольной сертификации; коммерческую работу не ограничивают."));
    if (!state.assignmentId) {
      var grid = node("div", null, "academy-grid"); state.course.modules.filter(function (m) { return m.id !== "m07"; }).forEach(function (m) { var assignmentId = "a" + m.id.slice(1); var info = (state.course.modules.find(function (x) { return x.id === m.id; }).lessons || []).find(function (l) { return (l.interaction.assignment_ids || []).includes(assignmentId); }); var c = card("Задание " + assignmentId.toUpperCase(), info ? info.title : m.title); c.append(btn("Открыть задание", function () { state.assignmentId = assignmentId; renderAssignments(); }, "small")); grid.append(c); }); v.append(grid); footer(v); setView(v); return;
    }
    renderAssignment(v, state.assignmentId); footer(v); setView(v);
  }
  function renderAssignment(parent, id) {
    var wrapper = node("section", null, "academy-panel"); wrapper.append(btn("← Все задания", function () { state.assignmentId = null; renderAssignments(); }, "secondary small"));
    var statusBox = node("div", null, "academy-feedback"), form = node("form", null, "academy-form-grid"), input = document.createElement("textarea"); input.className = "academy-field academy-textarea"; input.maxLength = 12000; input.required = true; input.placeholder = "Сформулируй свой ответ…"; input.setAttribute("aria-label", "Ответ на задание");
    api("/assignments/" + id).then(function (data) {
      var a = data.assignment; wrapper.append(node("h3", "Задание " + id.toUpperCase()), node("p", a.task)); var criteria = node("ul"); a.criteria.forEach(function (c) { criteria.append(node("li", c.name + " · до " + c.max_points + " баллов")); }); wrapper.append(criteria);
      var label = node("label", "Твой ответ", "academy-label"); label.append(input); form.append(label);
      var sourceFields = [];
      if (id === "a03") { wrapper.append(node("p", "Добавь официальные публичные HTTPS-страницы трёх компаний. Сервер загрузит только общедоступный текст с публичного адреса; аудио и закрытые кабинеты не принимаются.")); for (var i = 0; i < 3; i++) { var src = document.createElement("input"); src.type = "url"; src.required = true; src.placeholder = "https://официальный-сайт.ru/"; src.className = "academy-field"; src.setAttribute("aria-label", "Публичный источник " + (i + 1)); form.append(src); sourceFields.push(src); } }
      var submit = btn("Отправить на проверку", function () { if (!form.reportValidity()) return; submit.disabled = true; statusBox.textContent = "Проверяем ответ…"; var payload = { answer: input.value }; if (sourceFields.length) payload.sources = sourceFields.map(function (s) { return s.value; }); api("/assignments/" + id + "/submit", payload).then(function (r) { statusBox.replaceChildren(); statusBox.textContent = r.status === "needs_retry" ? r.reason : "Результат: " + r.score + "/100 · " + (r.passed ? "задание принято" : "нужно доработать"); statusBox.className = "academy-feedback " + (r.passed ? "good" : "bad"); if (r.criteria) { r.criteria.forEach(function (c) { statusBox.append(node("p", c.name + ": " + c.score + " баллов. " + c.evidence)); }); (r.recommendations || []).forEach(function (x) { statusBox.append(node("p", x)); }); } }).catch(function (e) { statusBox.textContent = e.message; statusBox.className = "academy-feedback bad"; }).finally(function () { submit.disabled = false; }); }); form.append(submit); wrapper.append(form, statusBox);
      api("/assignments/" + id + "/result").then(function (r) { var last = r.attempts && r.attempts[0]; if (last) statusBox.textContent = "Последняя сохранённая оценка: " + last.score + "/100 · " + (last.status === "passed" ? "зачтено" : "не зачтено") + ". Подробности прошлой попытки не хранятся."; });
    }).catch(function (e) { wrapper.append(node("p", e.message, "academy-error")); });
    parent.append(wrapper);
  }

  function requireNotice(parent, continueFn) {
    if (state.overview.consent && state.overview.consent.version === "academy-processing-1.0") return false;
    var box = node("section", null, "academy-notice"); box.append(node("strong", "Перед учебной симуляцией"), node("p", "Ответы на задания и симуляции отправляются YandexGPT для оценки. Если включить голос, аудио передаётся Yandex SpeechKit только для распознавания. Учебные аудио и диалоги не записываются в базу; сохраняются только прогресс и оценки. Не вводи реальные записи, имена клиентов, телефоны, адреса или коммерческую тайну."));
    var label = node("label", null, "academy-option"), check = document.createElement("input"); check.type = "checkbox"; label.append(check, document.createTextNode("Я ознакомился с этим уведомлением и буду использовать только вымышленные учебные данные.")); box.append(label);
    box.append(btn("Подтвердить ознакомление", function () { if (!check.checked) return showInline(box, "Отметьте ознакомление перед продолжением.", true); api("/notice", { version: "academy-processing-1.0", accepted: true }).then(function () { return refreshOverview(); }).then(function () { continueFn(); }).catch(function (e) { showInline(box, e.message, true); }); })); parent.append(box); return true;
  }
  function renderTrainer() {
    var v = node("section", null, "academy-view"); v.append(header("Переговорный тренажёр", "20 вымышленных сценариев. Текстовый и голосовой режимы идут отдельно от клиентских звонков и не расходуют пробные минуты."));
    if (requireNotice(v, renderTrainer)) { footer(v); setView(v); return; }
    if (!state.capabilities) { api("/trainer/capabilities").then(function (x) { state.capabilities = x; renderTrainer(); }).catch(showError); setBusy("Проверяем доступность тренажёра…"); return; }
    if (!state.scenarios.length) { api("/trainer/scenarios").then(function (x) { state.scenarios = x.scenarios || []; renderTrainer(); }).catch(showError); setBusy("Загружаем сценарии…"); return; }
    if (state.trainer) { renderTrainerSession(v); footer(v); setView(v); return; }
    if (!state.capabilities.model) { v.append(node("div", "Собеседник и оценивание требуют настроенной модели. Сейчас выбери другой раздел Академии; симуляция не будет изображать успешную работу без модели.", "academy-notice")); }
    if (!state.capabilities.speechRecognition) v.append(node("div", "Голосовой ввод недоступен в текущей конфигурации. Текстовый режим остаётся доступен.", "academy-notice"));
    var modebar = node("div", null, "academy-tags"), selectedMode = "text", textMode = node("button", "Текстовый режим", "academy-tag"), voiceMode = node("button", "Голосовой режим", "academy-tag"); textMode.type = voiceMode.type = "button"; textMode.setAttribute("aria-pressed","true"); voiceMode.setAttribute("aria-pressed","false"); textMode.onclick=function(){selectedMode="text";textMode.setAttribute("aria-pressed","true");voiceMode.setAttribute("aria-pressed","false")}; voiceMode.onclick=function(){selectedMode="voice";voiceMode.setAttribute("aria-pressed","true");textMode.setAttribute("aria-pressed","false")}; voiceMode.disabled=!state.capabilities.speechRecognition; modebar.append(textMode,voiceMode); v.append(modebar);
    var grid = node("div", null, "academy-scenario-grid"); state.scenarios.forEach(function (s) { var b = node("button", null, "academy-scenario"); b.type="button"; b.append(node("strong", s.title),node("span",s.role+" · вымышленный сценарий")); b.addEventListener("click", function(){startTrainer(s.id,selectedMode)}); grid.append(b); }); v.append(grid); footer(v); setView(v);
  }
  function startTrainer(scenarioId, mode) { setBusy("Открываем учебную симуляцию…"); api("/trainer/sessions",{scenarioId:scenarioId,mode:mode}).then(function(x){state.trainer={id:x.sessionId,scenario:x.scenario,mode:mode,messages:[{role:"assistant",text:x.reply}],ended:false};renderTrainer();}).catch(showError); }
  function renderTrainerSession(parent) {
    var s=state.trainer, wrap=node("section",null,"academy-panel"); wrap.append(btn("← Все сценарии",function(){stopRecording(false);state.trainer=null;renderTrainer()},"secondary small"),node("h3",s.scenario.title),node("p",s.scenario.role+" · учебная ситуация вымышленная"));
    var chat=node("div",null,"academy-chat"); s.messages.forEach(function(m){var b=node("div",null,"academy-bubble "+m.role);b.append(node("small",m.role==="assistant"?s.scenario.role:"Вы"),document.createTextNode(m.text));chat.append(b)}); wrap.append(chat);
    if(s.ended){wrap.append(node("p","Собеседник завершил разговор. Можно отправить попытку на оценку."));wrap.append(btn("Оценить симуляцию",function(){finishTrainer(wrap)},""));}
    else if(s.mode==="voice"){
      var tools=node("div",null,"academy-voice-tools"),canvas=document.createElement("canvas");canvas.className="academy-wave";canvas.width=700;canvas.height=90;canvas.setAttribute("aria-label","Индикатор аудиоактивности");var record=btn("Начать запись",function(){recordVoice(record,tools)});tools.append(canvas,record);wrap.append(tools,node("p","Запись до 45 секунд. После остановки микрофон освобождается, распознанный текст отправляется в симуляцию." ,"academy-reduced"));
      var transcriptForm=node("form",null,"academy-form-grid"), transcript=document.createElement("textarea");transcript.className="academy-field";transcript.maxLength=1200;transcript.placeholder="Здесь появится распознанный текст; его можно исправить перед отправкой.";transcript.setAttribute("aria-label","Распознанная реплика");var send=btn("Отправить реплику",function(){if(!transcript.value.trim())return;send.disabled=true;turnTrainer(transcript.value).then(function(){transcript.value=""}).catch(showError).finally(function(){send.disabled=false})});transcriptForm.append(transcript,send);wrap.append(transcriptForm);
    } else {
      var form=node("form",null,"academy-form-grid"), textarea=document.createElement("textarea");textarea.className="academy-field";textarea.maxLength=1200;textarea.required=true;textarea.placeholder="Напиши, что скажешь собеседнику…";textarea.setAttribute("aria-label","Твоя реплика");var submit=btn("Ответить",function(){if(!textarea.value.trim())return;submit.disabled=true;turnTrainer(textarea.value).then(function(){textarea.value=""}).catch(showError).finally(function(){submit.disabled=false})});form.append(textarea,submit);form.addEventListener("submit",function(e){e.preventDefault();submit.click()});wrap.append(form);
    }
    if(s.mode==="voice"&&s.messages.length>1&&!s.ended) wrap.append(btn("Завершить и оценить",function(){finishTrainer(wrap)},"secondary small")); parent.append(wrap);
  }
  function turnTrainer(message) { var text=String(message).trim(); if(!text)return Promise.reject(Error("Скажите или введите реплику.")); state.trainer.messages.push({role:"user",text:text}); return api("/trainer/sessions/"+state.trainer.id+"/turn",{text:text}).then(function(x){state.trainer.messages.push({role:"assistant",text:x.reply});state.trainer.ended=x.ended===true;if(window.speechSynthesis&&window.SpeechSynthesisUtterance&&!state.trainer.ended){var utterance=new SpeechSynthesisUtterance(x.reply);utterance.lang="ru-RU";window.speechSynthesis.speak(utterance)}renderTrainer();}).catch(function(e){state.trainer.messages.pop();throw e;}); }
  function finishTrainer(parent) { var buttons=parent.querySelectorAll("button");buttons.forEach(function(b){b.disabled=true}); api("/trainer/sessions/"+state.trainer.id+"/finish",{},"POST").then(function(r){state.trainer.result=r;renderTrainerResult();}).catch(function(e){buttons.forEach(function(b){b.disabled=false});showInline(parent,e.message,true)}); }
  function renderTrainerResult(){var s=state.trainer, v=node("section",null,"academy-view");v.append(header("Результат учебной симуляции",s.result.passed?"Целевой результат достигнут; можно повторить сценарий.":"Посмотри рекомендации и попробуй снова."));var box=node("section",null,"academy-panel");box.append(node("h3",s.result.score+" / 100"+(s.result.passed?" · зачтено":" · пока не зачтено")));(s.result.criteria||[]).forEach(function(c){var item=node("div",null,"academy-quiz-question");item.append(node("strong",c.name+" · "+c.score+"/20"),node("p",c.evidence));box.append(item)});(s.result.criticalErrors||[]).forEach(function(c){box.append(node("p","Критическая ошибка: "+c.code+" · "+c.evidence,"academy-feedback bad"))});(s.result.recommendations||[]).forEach(function(x){box.append(node("p",x,"academy-feedback"))});box.append(btn("Вернуться к сценариям",function(){state.trainer=null;renderTrainer()},"secondary"));v.append(box);footer(v);setView(v);refreshOverview(); }

  function recordVoice(button, tools) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) { showInline(tools,"Браузер не предоставляет доступ к микрофону. Переключитесь на текстовый режим.",true);return; }
    button.disabled=true;button.textContent="Запрашиваем микрофон…";
    navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,channelCount:1}}).then(function(stream){
      state.media=stream;state.chunks=[];var mime=MediaRecorder.isTypeSupported("audio/webm;codecs=opus")?"audio/webm;codecs=opus":"";state.recorder=new MediaRecorder(stream,mime?{mimeType:mime}:undefined);state.recordStart=Date.now();
      state.audioContext=new (window.AudioContext||window.webkitAudioContext)();var source=state.audioContext.createMediaStreamSource(stream), analyser=state.audioContext.createAnalyser();analyser.fftSize=256;source.connect(analyser);drawWave(tools.querySelector("canvas"),analyser);
      state.recorder.ondataavailable=function(e){if(e.data&&e.data.size)state.chunks.push(e.data)};
      state.recorder.onstop=function(){cleanupAudio();button.disabled=false;button.textContent="Начать запись";if(!state.chunks.length)return;decodeAndTranscribe(state.chunks).catch(function(e){showInline(tools,e.message,true)})};
      state.recorder.start(250);button.textContent="Остановить · 0 сек";button.disabled=false;button.onclick=function(){if(state.recorder&&state.recorder.state!=="inactive")state.recorder.stop()};
      state.recordTimer=window.setInterval(function(){var secs=Math.floor((Date.now()-state.recordStart)/1000);button.textContent="Остановить · "+secs+" сек";if(secs>=45&&state.recorder&&state.recorder.state!=="inactive")state.recorder.stop()},250);
    }).catch(function(){cleanupAudio();button.disabled=false;button.textContent="Начать запись";showInline(tools,"Нет доступа к микрофону. Проверьте разрешение браузера или выберите текстовый режим.",true)});
  }
  function drawWave(canvas, analyser) { if(!canvas)return;var ctx=canvas.getContext("2d"),data=new Uint8Array(analyser.frequencyBinCount);function frame(){if(!state.recorder||state.recorder.state==="inactive")return;state.analyserFrame=requestAnimationFrame(frame);analyser.getByteTimeDomainData(data);ctx.clearRect(0,0,canvas.width,canvas.height);ctx.strokeStyle=getComputedStyle(document.documentElement).getPropertyValue("--a-accent").trim();ctx.lineWidth=3;ctx.beginPath();for(var i=0;i<data.length;i++){var x=i/(data.length-1)*canvas.width,y=data[i]/255*canvas.height;if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y)}ctx.stroke()}frame(); }
  function downsample(buffer, inputRate, outputRate) { var ratio=inputRate/outputRate, length=Math.floor(buffer.length/ratio), out=new Float32Array(length);for(var i=0;i<length;i++){var start=Math.floor(i*ratio),end=Math.floor((i+1)*ratio),sum=0;for(var j=start;j<end&&j<buffer.length;j++)sum+=buffer[j];out[i]=sum/Math.max(1,end-start)}return out; }
  function wav(samples, rate) { var b=new ArrayBuffer(44+samples.length*2),v=new DataView(b);function str(o,s){for(var i=0;i<s.length;i++)v.setUint8(o+i,s.charCodeAt(i))}str(0,"RIFF");v.setUint32(4,36+samples.length*2,true);str(8,"WAVE");str(12,"fmt ");v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,rate,true);v.setUint32(28,rate*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);str(36,"data");v.setUint32(40,samples.length*2,true);for(var i=0;i<samples.length;i++){var s=Math.max(-1,Math.min(1,samples[i]));v.setInt16(44+i*2,s<0?s*32768:s*32767,true)}return new Blob([b],{type:"audio/wav"}); }
  function decodeAndTranscribe(chunks) { var blob=new Blob(chunks),ctx=new (window.AudioContext||window.webkitAudioContext)();return blob.arrayBuffer().then(function(ab){return ctx.decodeAudioData(ab)}).then(function(audio){var samples=downsample(audio.getChannelData(0),audio.sampleRate,16000);return api("/trainer/stt",wav(samples,16000),"POST",true)}).then(function(r){var textarea=root.querySelector(".academy-voice-tools + p + form textarea")||root.querySelector(".academy-form-grid textarea");if(textarea){textarea.value=r.text;textarea.focus()}return r}).finally(function(){ctx.close().catch(function(){})}); }
  function cleanupAudio() { if(state.recordTimer){clearInterval(state.recordTimer);state.recordTimer=0}if(state.analyserFrame){cancelAnimationFrame(state.analyserFrame);state.analyserFrame=0}if(state.media){state.media.getTracks().forEach(function(t){t.stop()});state.media=null}if(state.audioContext){state.audioContext.close().catch(function(){});state.audioContext=null}state.recorder=null; }
  function stopRecording(submit) { if(state.recorder&&state.recorder.state!=="inactive"){state.recorder.onstop=submit?state.recorder.onstop:function(){cleanupAudio()};state.recorder.stop()}else cleanupAudio(); }
  document.addEventListener("visibilitychange",function(){if(document.hidden)stopRecording(false)});window.addEventListener("beforeunload",function(){stopRecording(false)});

  function renderExam() {
    var v=node("section",null,"academy-view");v.append(header("Добровольная аттестация","10 случайных вопросов и один практический кейс. Жёсткого таймера и лимита попыток нет. Сертификат подтверждает только обучение."));
    if(requireNotice(v,renderExam)){footer(v);setView(v);return}
    if(!state.exam){var box=node("section",null,"academy-panel");box.append(node("p","Экзамен можно начать в любое время. Для сертификата дополнительно нужно выполнить сертификационные требования модулей 1–6. Результат не влияет на коммерческий кабинет."));if(!state.overview.certification.enabled)box.append(node("div","Автовыдача сертификатов пока выключена до пилотной проверки оценивания. Экзамен можно пройти, результат сохранится.","academy-notice"));box.append(btn("Начать попытку",function(){setBusy("Собираем вариант…");api("/exam/start",{},"POST").then(function(x){state.exam={attemptId:x.attemptId,version:x.version,questions:x.questions,case:x.case};renderExam()}).catch(showError)}));v.append(box);api("/exam/history").then(function(x){if(x.attempts&&x.attempts.length){var h=node("section",null,"academy-panel");h.append(node("h3","Предыдущие попытки"));x.attempts.forEach(function(a){h.append(node("p",new Date(a.created).toLocaleDateString("ru-RU")+" · "+(a.totalScore==null?"оценка ожидает повторной обработки":a.totalScore+"/100")+" · "+(a.passed?"экзамен пройден":"без сертификата")))});v.append(h)}});footer(v);setView(v);return;}
    renderExamForm(v);footer(v);setView(v);
  }
  function renderExamForm(v) {
    var x=state.exam, form=node("form",null,"academy-panel");form.append(node("div","Версия материала: "+x.version,"academy-pill"),node("h3","Теоретическая часть"));
    x.questions.forEach(function(q,i){var fs=document.createElement("fieldset");fs.className="academy-quiz-question";fs.append(node("legend",(i+1)+". "+q.question));var choices=node("div",null,"academy-options");q.options.forEach(function(o){var label=node("label",null,"academy-option"),radio=document.createElement("input");radio.type="radio";radio.name=q.exam_id;radio.value=o.id;label.append(radio,document.createTextNode(o.text));choices.append(label)});fs.append(choices);form.append(fs)});
    form.append(node("h3","Практический кейс: "+x.case.title));form.append(node("p",x.case.company+" · "+x.case.role+" · учебная ситуация вымышленная"));form.append(node("p",x.case.context));form.append(node("p","Возражение: «"+x.case.objection+"»"));
    var fields=[["company_fit","Как оцениваешь пригодность компании?"],["decision_maker","Кого выберешь для разговора и почему?"],["first_contact","Сформулируй первое обращение до возражения."],["objection_response","Ответь на возражение и выбери следующий шаг."]],areas={};fields.forEach(function(item){var label=node("label",item[1],"academy-label"),area=document.createElement("textarea");area.className="academy-field academy-textarea";area.required=true;area.maxLength=2400;area.setAttribute("aria-label",item[1]);label.append(area);form.append(label);areas[item[0]]=area});
    var feedback=node("div","Ответы остаются в этой форме, пока ты не отправишь успешную оценку. При технической ошибке можно повторить.","academy-feedback"),submit=btn("Отправить на оценку",function(){if(!form.reportValidity())return;var theory={};x.questions.forEach(function(q){var selected=form.querySelector('input[name="'+q.exam_id+'"]:checked');if(selected)theory[q.exam_id]=selected.value});if(Object.keys(theory).length!==10){feedback.textContent="Ответь на все десять вопросов.";feedback.className="academy-feedback bad";return}var practice={};Object.keys(areas).forEach(function(k){practice[k]=areas[k].value});submit.disabled=true;feedback.textContent="Экзаменатор проверяет ответы…";api("/exam/"+x.attemptId+"/submit",{theoryAnswers:theory,practice:practice}).then(function(r){state.exam.result=r;state.exam=null;state.examResult=r;renderExamResult()}).catch(function(e){feedback.textContent=e.message;feedback.className="academy-feedback bad";submit.disabled=false})});form.append(feedback,submit);v.append(form);
  }
  function renderExamResult(){var r=state.examResult,v=node("section",null,"academy-view");v.append(header("Результат аттестации","Сервер посчитал баллы; коммерческий статус и выплаты не меняются."));var box=node("section",null,"academy-panel");box.append(node("h3",r.totalScore+" / 100"+(r.examPassed?" · экзамен пройден":" · порог не достигнут")),node("p","Теория: "+r.theoryScore+" / 40 · практика: "+r.practiceScore+" / 60"));if(!r.certificationEligible)box.append(node("p","Сертификационные требования модулей 1–6 пока не выполнены." ,"academy-notice"));if(!r.certificationEnabled&&r.examPassed)box.append(node("p","Пилот проверки модели ещё не пройден; сертификат автоматически не выдан.","academy-notice"));Object.keys(r.checks||{}).forEach(function(key){box.append(node("p",(r.checks[key]?"✓ ":"• ")+key.replace(/_/g," ")+" — "+String(r.evidence[key]||"")))});(r.criticalErrors||[]).forEach(function(e){box.append(node("p","Критическая ошибка: "+e.code+" · "+e.evidence,"academy-feedback bad"))});(r.recommendations||[]).forEach(function(a){box.append(node("p",a,"academy-feedback"))});if(r.certificate)box.append(btn("Открыть сертификат",function(){state.examResult=null;setRoute("certificate",true)}));box.append(btn("К экзамену",function(){state.exam=null;state.examResult=null;renderExam()},"secondary"));v.append(box);footer(v);setView(v);refreshOverview();}

  function renderAchievements(){var v=node("section",null,"academy-view");v.append(header("Достижения","Учебные значки начисляются по сохранённому прогрессу. Коммерческие — только по подтверждённым уникальным клиентам."));var grid=node("div",null,"academy-achievement-grid");state.overview.achievements.forEach(function(a){var c=node("article",null,"academy-achievement"+(a.earned?" earned":""));c.append(node("b",a.title),node("span",a.criteria));if(a.code==="first_lead")c.append(node("span","Не отслеживается: в текущем потоке кабинета нет статуса квалификации лида."));else if(a.earned)c.append(node("span","Получено · "+new Date(a.earnedAt).toLocaleDateString("ru-RU")));else c.append(node("span","Пока не получено"));grid.append(c)});v.append(grid);footer(v);setView(v);}

  function renderCertificate(){var v=node("section",null,"academy-view");v.append(header("Сертификат","Внутреннее подтверждение добровольного обучения. Это не государственная квалификация."));if(requireNotice(v,renderCertificate)){footer(v);setView(v);return}setBusy("Проверяем сертификат…");api("/certificate").then(function(x){var cert=x.certificate;v.replaceChildren(header("Сертификат","Внутреннее подтверждение добровольного обучения. Это не государственная квалификация."));if(!cert){v.append(node("section","Сертификат пока не выдан. Для него нужно сдать экзамен на 90/100 без критических ошибок и выполнить требования модулей 1–6.","academy-panel"));if(!state.overview.certification.enabled)v.append(node("div","Автоматическая выдача сертификатов закрыта до пилота оценивания.","academy-notice"));v.append(btn("Перейти к экзамену",function(){setRoute("exam",true)}));footer(v);setView(v);return}var box=node("section",null,"academy-panel");box.append(node("h3","Сертификат "+cert.id),node("p",cert.name+" · "+cert.score+"/100 · "+new Date(cert.issued_at).toLocaleDateString("ru-RU")),link("Скачать PDF",API+"/certificate.pdf",""));var label=node("label",null,"academy-option"),check=document.createElement("input");check.type="checkbox";check.checked=Boolean(cert.public_opt_in_at&&!cert.revoked_at);label.append(check,document.createTextNode("Разрешаю публично показывать моё имя, результат экзамена и дату сертификата по ссылке проверки."));box.append(node("p","Публикация выключена по умолчанию. Ссылка раскрывает только имя, результат, версию программы и дату выдачи; её можно отозвать."),label);var feedback=node("div","","academy-feedback"),save=btn(check.checked?"Сохранить публикацию":"Опубликовать сертификат",function(){save.disabled=true;api("/certificate/public",{id:cert.id,visible:check.checked,consent:check.checked}).then(function(x){feedback.textContent=x.public?"Публичная ссылка: "+location.origin+x.url:"Публичная ссылка отозвана.";feedback.className="academy-feedback good";if(x.public){var copy=btn("Скопировать ссылку",function(){navigator.clipboard.writeText(location.origin+x.url).then(function(){copy.textContent="Скопировано"})},"secondary small");box.append(copy)}refreshOverview()}).catch(function(e){feedback.textContent=e.message;feedback.className="academy-feedback bad"}).finally(function(){save.disabled=false})});box.append(save,feedback);if(cert.public_opt_in_at&&!cert.revoked_at)box.append(btn("Отозвать публичную ссылку",function(){api("/certificate/public",{id:cert.id,visible:false,consent:false}).then(function(){renderCertificate()}).catch(showError)},"secondary small"));v.append(box);footer(v);setView(v)}).catch(showError);}

  function renderPublicCertificate() {
    var main=node("main",null,"academy-public-cert"), token=location.pathname.split("/").pop();main.append(node("span","Timecode Academy","academy-kicker"),node("h1","Проверка сертификата"));document.body.replaceChildren(main);fetch("/api/academy/certificates/"+encodeURIComponent(token),{credentials:"same-origin"}).then(function(r){return r.json().then(function(x){if(!r.ok)throw Error(x.error||"Сертификат недоступен");return x.certificate})}).then(function(c){main.append(node("p","Публичная проверка успешно пройдена.","academy-feedback good"),node("h2",c.name),node("p","Результат: "+c.score+" из 100"),node("p","Программа: "+c.version),node("p","Выдан: "+new Date(c.issuedAt).toLocaleDateString("ru-RU")),node("p","Идентификатор: "+c.id),link("Timecode Calls","/"))}).catch(function(e){main.append(node("p",e.message,"academy-feedback bad"),link("На сайт","/"))});
  }
  function refreshOverview() { return api("/overview").then(function(o){state.overview=o;return o}); }
  function initialize() {
    initTheme();
    if (/^\/partner\/certificate\//.test(location.pathname)) { renderPublicCertificate(); return; }
    document.querySelectorAll(".academy-nav a[data-route]").forEach(function(a){a.addEventListener("click",function(e){e.preventDefault();setRoute(a.dataset.route,true)})});window.addEventListener("popstate",function(){setRoute(routeFromHash(),false)});window.addEventListener("hashchange",function(){setRoute(routeFromHash(),false)});
    setBusy("Загружаем курс и прогресс…");Promise.all([api("/content"),api("/overview")]).then(function(result){state.course=result[0].course;state.knowledge=result[0].knowledge;state.overview=result[1];document.documentElement.setAttribute("data-theme",document.documentElement.getAttribute("data-theme")||"dark");root.hidden=false;setRoute(routeFromHash(),false)}).catch(function(e){if(!authError(e))showError(e)});
  }
  initialize();
})();
