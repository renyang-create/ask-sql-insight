(() => {
  "use strict";

  const state = { catalog: null, currentAnswer: null, activeChart: null, chartResizeObserver: null, catalogRequest: null, checksRequest: null };
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const elements = {
    question: $("#question"),
    form: $("#query-form"),
    submit: $("#submit-query"),
    submitLabel: $("#submit-label"),
    feedback: $("#question-feedback"),
    status: $("#query-status"),
    examples: $("#examples"),
    result: $("#result-area"),
    datasetLink: $("#dataset-link"),
    datasetName: $("#dataset-name"),
    catalogContent: $("#catalog-content"),
    catalogStatus: $("#catalog-status"),
    checksContent: $("#checks-content"),
    checksStatus: $("#checks-status"),
    runChecks: $("#run-checks")
  };

  function text(value, fallback = "—") {
    return value === null || value === undefined || value === "" ? fallback : String(value);
  }

  function appendText(parent, value, className) {
    const node = document.createTextNode(text(value));
    if (className) node.className = className;
    parent.appendChild(node);
    return node;
  }

  function formatValue(value, format) {
    if (value === null || value === undefined) return "—";
    if (format === "money") {
      const number = Number(value);
      return Number.isFinite(number) ? `¥${number.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : String(value);
    }
    if (format === "integer") {
      const number = Number(value);
      return Number.isFinite(number) ? number.toLocaleString("zh-CN", { maximumFractionDigits: 0 }) : String(value);
    }
    return String(value);
  }

  function formatExpected(value) {
    if (value === null || value === undefined) return "—";
    if (typeof value === "object") return JSON.stringify(value, null, 2);
    return String(value);
  }

  async function request(url, options) {
    const response = await fetch(url, options);
    let data;
    try { data = await response.json(); } catch (_) { throw new Error("服务返回了无法读取的数据。", { cause: _ }); }
    if (!response.ok) throw new Error(data && data.error ? data.error : `请求失败（${response.status}）`);
    return data;
  }

  function showFeedback(message, kind = "error") {
    elements.feedback.textContent = message;
    elements.feedback.className = `field-error ${kind}`;
  }

  function clearFeedback() {
    elements.feedback.textContent = "";
    elements.feedback.className = "field-error";
  }

  function setWorking(working) {
    elements.submit.disabled = working;
    elements.submit.classList.toggle("is-working", working);
    elements.submitLabel.textContent = working ? "正在查询…" : "运行查询";
    $("#preview-query").disabled = working;
    if (working) elements.status.textContent = "正在处理问题";
    else if (!elements.status.textContent.includes("完成") && !elements.status.textContent.includes("预览")) elements.status.textContent = "";
  }

  function setResultStatus(message) {
    elements.status.textContent = message;
  }

  function makeResultHeading(answer) {
    const heading = document.createElement("div");
    heading.className = "output-heading";
    const title = document.createElement("h2");
    title.textContent = "查询结果";
    const facts = document.createElement("div");
    facts.className = "run-facts";
    const stateText = document.createElement("span");
    stateText.className = "run-state";
    stateText.textContent = "已完成";
    facts.appendChild(stateText);
    const elapsed = document.createElement("span");
    elapsed.textContent = `${Number(answer.elapsed_ms || 0).toLocaleString("zh-CN")} ms`;
    facts.appendChild(elapsed);
    heading.append(title, facts);
    return heading;
  }

  function makeTable(answer) {
    const table = document.createElement("table");
    table.setAttribute("aria-label", answer.title || "查询结果表");
    const thead = document.createElement("thead");
    const headerRow = document.createElement("tr");
    const columns = Array.isArray(answer.columns) ? answer.columns : [];
    columns.forEach((column) => {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = text(column.label, column.key);
      if (column.format === "integer" || column.format === "money") th.className = "numeric";
      headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);
    const tbody = document.createElement("tbody");
    const rows = Array.isArray(answer.rows) ? answer.rows : [];
    if (!rows.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = Math.max(columns.length, 1);
      td.className = "empty-cell";
      td.textContent = "查询成功，但没有符合条件的记录。";
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      rows.forEach((row) => {
        const tr = document.createElement("tr");
        columns.forEach((column) => {
          const td = document.createElement("td");
          const isNumeric = column.format === "integer" || column.format === "money";
          if (isNumeric) td.classList.add("numeric");
          if (column.format === "money") td.classList.add("money");
          if (row[column.key] === null || row[column.key] === undefined) td.classList.add("is-null");
          td.textContent = formatValue(row[column.key], column.format);
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
    }
    table.appendChild(tbody);
    const wrap = document.createElement("div");
    wrap.className = "table-scroll";
    wrap.tabIndex = 0;
    wrap.setAttribute("aria-label", "结果表格，可横向或纵向滚动");
    wrap.appendChild(table);
    return wrap;
  }

  const chartColor = "#257de0";
  let querySequence = 0;
  let mountChart = null;

  function resizeChart() {
    if (mountChart && mountChart()) return;
    if (state.activeChart && !$("#notebook").hidden) state.activeChart.resize();
  }
  window.addEventListener("resize", resizeChart, { passive: true });

  function disposeChart() {
    mountChart = null;
    if (state.chartResizeObserver) state.chartResizeObserver.disconnect();
    if (state.activeChart) state.activeChart.dispose();
    state.chartResizeObserver = null;
    state.activeChart = null;
  }

  function makeChartPanel(answer) {
    const panel = document.createElement("section");
    panel.className = "surface chart-panel";
    panel.setAttribute("aria-label", "查询结果图表");
    const head = document.createElement("div");
    head.className = "chart-panel-head";
    const title = document.createElement("h3");
    title.textContent = "结果可视化";
    const kind = document.createElement("span");
    kind.className = "chart-panel-subtitle";
    kind.textContent = "图表仅用于辅助阅读，完整数值见结果表格";
    head.append(title, kind);
    panel.appendChild(head);

    const spec = answer.chart && typeof answer.chart === "object" ? answer.chart : {};
    const columns = Array.isArray(answer.columns) ? answer.columns : [];
    const rows = Array.isArray(answer.rows) ? answer.rows : [];
    const xColumn = spec.x_axis ? columns.find((column) => column.key === spec.x_axis) : null;
    const yColumn = spec.y_axis ? columns.find((column) => column.key === spec.y_axis) : null;
    const validType = spec.type === "bar" || spec.type === "line";
    const validRows = rows.filter(row => row && Object.hasOwn(row, spec.y_axis) && Number.isFinite(row[spec.y_axis]) && Object.hasOwn(row, spec.x_axis) && (typeof row[spec.x_axis] === 'string' || Number.isFinite(row[spec.x_axis])));
    title.textContent = text(spec.title, '结果可视化');
    if (spec.type === 'kpi' && yColumn && rows.length === 1 && Number.isFinite(rows[0][spec.y_axis])) {
      kind.textContent = yColumn.label;
      const value = document.createElement('strong'); value.className = 'metric-value';
      value.textContent = formatValue(rows[0][spec.y_axis], yColumn.format); panel.append(value); return panel;
    }
    if (spec.type === "kpi") {
      const empty = document.createElement("p"); empty.className = "chart-empty";
      empty.textContent = rows.length > 1 ? "当前问题返回多个指标，逐列查看结果表更清晰。" : "单项汇总值见结果表。";
      panel.append(empty); return panel;
    }
    if (!validType || !xColumn || !yColumn || !validRows.length || validRows.length !== rows.length || !window.echarts) {
      const empty = document.createElement('p'); empty.className = 'chart-empty';
      empty.textContent = !rows.length ? '没有符合条件的记录。' : !window.echarts ? '图表库未能加载，完整数据见结果表。' : '本次结果没有可绘制的数值序列，完整数据见结果表。';
      panel.append(empty); return panel;
    }

    const canvas = document.createElement("div");
    canvas.className = "chart-canvas";
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `${text(spec.title, answer.title)}：${text(xColumn.label, xColumn.key)}与${text(yColumn.label, yColumn.key)}对比`);
    panel.appendChild(canvas);
    const horizontal = spec.type === "bar" && spec.horizontal === true;
    const labels = validRows.map((row) => String(row[spec.x_axis]));
    const values = validRows.map((row) => row[spec.y_axis]);
    const money = yColumn.format === "money";
    const formatNumber = (value) => money
      ? `¥${Number(value).toLocaleString("zh-CN", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`
      : Number(value).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
    const option = {
      animation: false,
      color: [chartColor],
      grid: { left: 12, right: 22, top: 30, bottom: 15, containLabel: true },
      tooltip: {
        trigger: "axis", renderMode: "richText", confine: true,
        axisPointer: { type: horizontal ? "shadow" : spec.type === "line" ? "cross" : "shadow" },
        backgroundColor: "#fffefa", borderColor: "#d4dbd0", borderWidth: 1,
        textStyle: { color: "#1c2c26", fontFamily: "Inter, Segoe UI, sans-serif" },
        formatter: (items) => {
          const item = Array.isArray(items) ? items[0] : items;
          const label = String(item.axisValueLabel).replace(/[&<>\"']/g, "");
          return `${label}\\n${text(yColumn.label, yColumn.key)}：${formatNumber(item.value)}`;
        }
      },
      xAxis: horizontal
        ? { type: "value", axisLabel: { color: "#526158", formatter: formatNumber }, axisLine: { lineStyle: { color: "#c2c2c2" } }, splitLine: { lineStyle: { color: "#e3e7de" } } }
        : { type: "category", data: labels, axisLabel: { color: "#526158", interval: 0, rotate: labels.length > 6 ? 30 : 0, hideOverlap: true }, axisLine: { lineStyle: { color: "#c2c2c2" } }, axisTick: { alignWithLabel: true } },
      yAxis: horizontal
        ? { type: "category", data: labels, axisLabel: { color: "#526158", width: 120, overflow: "truncate" }, axisLine: { show: false }, axisTick: { show: false } }
        : { type: "value", name: text(yColumn.label, yColumn.key), nameTextStyle: { color: "#626e65" }, axisLabel: { color: "#526158", formatter: formatNumber }, axisLine: { show: false }, splitLine: { lineStyle: { color: "#e3e7de" } } },
      series: [{
        name: text(yColumn.label, yColumn.key),
        type: spec.type,
        data: values,
        smooth: false,
        showSymbol: spec.type === "line",
        symbolSize: 9,
        lineStyle: { width: 2, cap: "round", join: "round" },
        areaStyle: spec.type === "line" ? { color: "rgba(29, 96, 74, .10)" } : undefined,
        itemStyle: { color: chartColor, borderRadius: spec.type === "bar" ? horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0] : 0 },
        barMaxWidth: 24,
        barCategoryGap: "42%",
        emphasis: { focus: "series" }
      }]
    };
    if (horizontal) {
      option.xAxis.axisLabel.formatter = formatNumber;
      option.yAxis.inverse = true;
    }
    mountChart = () => {
      if (!canvas.isConnected || !canvas.clientWidth || !canvas.clientHeight) return false;
      mountChart = null;
      try {
        state.activeChart = window.echarts.init(canvas, null, {renderer: 'canvas'});
        state.activeChart.setOption(option);
        if (window.ResizeObserver) {
          state.chartResizeObserver = new ResizeObserver(() => { if (canvas.clientWidth) state.activeChart?.resize(); });
          state.chartResizeObserver.observe(canvas);
        }
        return true;
      } catch {
        disposeChart(); canvas.remove(); kind.textContent = '图表暂不可用，请查看结果表。';
        return true;
      }
    };
    requestAnimationFrame(resizeChart);
    const note = document.createElement("p");
    note.className = "chart-note";
    note.textContent = `${text(xColumn.label, xColumn.key)} · ${text(yColumn.label, yColumn.key)}${spec.type === "line" ? " · 按时间顺序" : ""}`;
    panel.appendChild(note);
    return panel;
  }

  function makeAssumptions(answer) {
    const sheet = document.createElement("section");
    sheet.className = "surface";
    const head = document.createElement("div");
    head.className = "sheet-head";
    const heading = document.createElement("div");
    heading.className = "line-heading";
    const title = document.createElement("h3");
    title.textContent = "业务口径";
    const label = document.createElement("span");
    label.className = "meta-label";
    label.textContent = "生成时采用";
    heading.append(title, label);
    head.appendChild(heading);
    const list = document.createElement("ul");
    list.className = "notes";
    (answer.assumptions || []).forEach((assumption) => {
      const li = document.createElement("li");
      li.textContent = assumption;
      list.appendChild(li);
    });
    if (!list.children.length) {
      const li = document.createElement("li"); li.textContent = "接口未返回额外口径。"; list.appendChild(li);
    }
    head.appendChild(list);
    sheet.appendChild(head);
    const foot = document.createElement("div");
    foot.className = "sheet-foot";
    const note = document.createElement("p");
    note.className = "subtle";
    note.textContent = "口径来自后端规则，不是对结果的事后解释。";
    foot.appendChild(note);
    sheet.appendChild(foot);
    return sheet;
  }

  function makeSqlSheet(answer) {
    const sheet = document.createElement("section");
    sheet.className = "sql-sheet";
    const heading = document.createElement("div"); heading.className = "sql-heading";
    const title = document.createElement("h3"); title.textContent = "SQL 与参数";
    const dialect = document.createElement("span"); dialect.className = "dialect"; dialect.textContent = text(answer.dialect, "SQLite");
    heading.append(title, dialect); sheet.appendChild(heading);
    const sql = document.createElement("pre"); sql.className = "sql-code"; sql.tabIndex = 0; sql.setAttribute("aria-label", "生成的 SQL"); sql.textContent = text(answer.sql, "接口未返回 SQL"); sheet.appendChild(sql);
    const paramRow = document.createElement("div"); paramRow.className = "param-row";
    const paramHeading = document.createElement("h4"); paramHeading.textContent = "绑定参数";
    const params = document.createElement("code"); params.className = "params-code"; params.textContent = JSON.stringify(Array.isArray(answer.params) ? answer.params : [], null, 2);
    paramRow.append(paramHeading, params); sheet.appendChild(paramRow);
    return sheet;
  }

  function makePlan(answer) {
    const details = document.createElement("details"); details.className = "surface plan";
    const summary = document.createElement("summary"); summary.className = "disclosure-bar";
    const title = document.createElement("span"); title.className = "disclosure-title"; title.textContent = "SQLite 执行计划";
    const label = document.createElement("span"); label.className = "meta-label"; label.textContent = "可展开查看";
    summary.append(title, label); details.appendChild(summary);
    const body = document.createElement("div"); body.className = "plan-body";
    const planTableWrap = document.createElement("div");
    const planRows = Array.isArray(answer.query_plan) ? answer.query_plan : [];
    if (planRows.length) {
      const table = document.createElement("table");
      const head = document.createElement("thead"); const tr = document.createElement("tr");
      ["步骤", "父级", "SQLite detail"].forEach((labelText) => { const th = document.createElement("th"); th.textContent = labelText; tr.appendChild(th); });
      head.appendChild(tr); table.appendChild(head);
      const tbody = document.createElement("tbody");
      planRows.forEach((row) => { const rowEl = document.createElement("tr"); [row.id, row.parent, row.detail].forEach((value) => { const td = document.createElement("td"); td.textContent = text(value); rowEl.appendChild(td); }); tbody.appendChild(rowEl); });
      table.appendChild(tbody); planTableWrap.appendChild(table);
    } else { const note = document.createElement("p"); note.className = "subtle"; note.textContent = "接口未返回执行计划。"; planTableWrap.appendChild(note); }
    body.appendChild(planTableWrap);
    const tips = document.createElement("div");
    const tipsHeading = document.createElement("h4"); tipsHeading.textContent = "建议"; tips.appendChild(tipsHeading);
    const tipList = document.createElement("ul"); tipList.className = "notes";
    (answer.tips || []).forEach((tip) => { const li = document.createElement("li"); li.textContent = tip; tipList.appendChild(li); });
    if (!tipList.children.length) { const li = document.createElement("li"); li.textContent = "暂无额外建议。"; tipList.appendChild(li); }
    tips.appendChild(tipList); body.appendChild(tips); details.appendChild(body);
    return details;
  }

  function renderAnswer(answer) {
    disposeChart();
    state.currentAnswer = answer;
    elements.result.replaceChildren();
    const heading = makeResultHeading(answer); elements.result.appendChild(heading);
    const titleLine = document.createElement("p"); titleLine.className = "sr-only"; titleLine.textContent = answer.title || "查询结果"; elements.result.appendChild(titleLine);
    const grid = document.createElement("div"); grid.className = "output-grid";
    const resultSheet = document.createElement("section"); resultSheet.className = "surface";
    const head = document.createElement("div"); head.className = "sheet-head";
    const title = document.createElement("h3"); title.textContent = text(answer.title, "查询结果"); head.appendChild(title);
    const asked = document.createElement("p"); asked.className = "asked"; const label = document.createElement("span"); label.className = "meta-label"; label.textContent = "提问"; asked.append(label, document.createTextNode(text(answer.question, elements.question.value))); head.appendChild(asked); resultSheet.appendChild(head);
    resultSheet.appendChild(makeTable(answer));
    const foot = document.createElement("div"); foot.className = "sheet-foot"; const note = document.createElement("p"); note.className = "subtle"; note.textContent = `${Array.isArray(answer.rows) ? answer.rows.length : 0} 行结果 · 金额单位：人民币（元）`; foot.appendChild(note); resultSheet.appendChild(foot);
    grid.append(resultSheet, makeAssumptions(answer)); elements.result.appendChild(grid); elements.result.append(makeChartPanel(answer), makeSqlSheet(answer), makePlan(answer));
    setResultStatus(`查询完成：${answer.title || "已返回结果"}`);
  }

  function renderError(message, preview) {
    disposeChart();
    elements.result.replaceChildren();
    const notice = document.createElement("div"); notice.className = "notice error";
    const title = document.createElement("h3"); title.textContent = "查询没有完成";
    const question = document.createElement("p"); question.className = "asked"; question.textContent = message;
    const retry = document.createElement("button"); retry.type = "button"; retry.className = "text-button"; retry.textContent = "重试这次查询"; retry.addEventListener("click", event => runQuery(event, preview));
    notice.append(title, question, retry); elements.result.appendChild(notice); setResultStatus(`查询失败：${message}`);
  }

  async function runQuery(event, preview = false) {
    if (event) event.preventDefault();

    const question = elements.question.value.trim();
    if (!question) { elements.question.setAttribute("aria-invalid", "true"); showFeedback("请输入一个业务问题。", "error"); elements.question.focus(); return; }
    elements.question.removeAttribute("aria-invalid"); clearFeedback(); setWorking(true);
    disposeChart();
    elements.result.replaceChildren();
    const working = document.createElement("p"); working.className = "notice working"; working.textContent = "正在读取规则并执行 SQLite 查询…"; elements.result.appendChild(working);
    const current = ++querySequence;
    if (preview) working.textContent = '正在生成 SQL 预览…';
    try {
      const result = await request(preview ? '/api/preview' : '/api/query', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({question})});
      if (current !== querySequence) return;
      if (preview) {
        const title = document.createElement('h2'); title.textContent = 'SQL 预览 · 未执行';
        elements.result.replaceChildren(title, makeSqlSheet(result), makeAssumptions(result));
        setResultStatus('预览已生成，未执行查询');
      } else renderAnswer(result);
    } catch (error) { if (current === querySequence) renderError(error.message, preview); }
    finally { if (current === querySequence) setWorking(false); }
  }

  function renderExamples(examples) {
    elements.examples.replaceChildren();
    if (!examples.length) { const note = document.createElement("p"); note.className = "subtle"; note.textContent = "暂无示例问题。"; elements.examples.appendChild(note); return; }
    const list = document.createElement("ul"); list.className = "example-list";
    examples.forEach((example) => { const item = document.createElement("li"); const button = document.createElement("button"); button.className = "example-button"; button.type = "button"; button.textContent = example; const arrow = document.createElement("span"); arrow.className = "example-arrow"; arrow.setAttribute("aria-hidden", "true"); arrow.textContent = "→"; button.appendChild(arrow); button.addEventListener("click", () => { elements.question.value = example; runQuery(); }); item.appendChild(button); list.appendChild(item); });
    elements.examples.appendChild(list);
  }

  function makeCatalogTable(columns) {
    const table = document.createElement("table"); const thead = document.createElement("thead"); const hr = document.createElement("tr");
    ["字段", "类型", "说明"].forEach((label) => { const th = document.createElement("th"); th.textContent = label; hr.appendChild(th); }); thead.appendChild(hr); table.appendChild(thead);
    const tbody = document.createElement("tbody");
    (columns || []).forEach((column) => { const tr = document.createElement("tr"); [column.name, column.type, column.description].forEach((value, index) => { const td = document.createElement("td"); if (index === 0) td.className = "cell-code"; td.textContent = text(value); tr.appendChild(td); }); tbody.appendChild(tr); });
    table.appendChild(tbody); const wrap = document.createElement("div"); wrap.className = "table-scroll"; wrap.appendChild(table); return wrap;
  }

  function renderCatalog(catalog) {
    state.catalog = catalog;
    elements.datasetLink.hidden = false; elements.datasetName.textContent = text(catalog.dataset, "本地零售数据");
    elements.catalogContent.replaceChildren();
    const record = document.createElement("dl"); record.className = "surface dataset-record";
    [["数据集", catalog.dataset], ["方言", catalog.dialect], ["版本", catalog.version]].forEach(([label, value]) => { const box = document.createElement("div"); const dt = document.createElement("dt"); dt.textContent = label; const dd = document.createElement("dd"); dd.textContent = text(value); box.append(dt, dd); record.appendChild(box); });
    elements.catalogContent.appendChild(record);
    const grid = document.createElement("div"); grid.className = "catalog-grid";
    const tablesSection = document.createElement("section"); const tableHeading = document.createElement("div"); tableHeading.className = "line-heading"; const tableTitle = document.createElement("h2"); tableTitle.textContent = "数据表"; const tableCount = document.createElement("span"); tableCount.className = "meta-label"; tableCount.textContent = `${(catalog.tables || []).length} 张`; tableHeading.append(tableTitle, tableCount); tablesSection.appendChild(tableHeading);
    (catalog.tables || []).forEach((tableInfo, index) => { const details = document.createElement("details"); details.className = "surface schema"; if (index === 0) details.open = true; const summary = document.createElement("summary"); summary.className = "disclosure-bar"; const title = document.createElement("span"); title.className = "disclosure-title"; const name = document.createElement("span"); name.className = "schema-name"; name.textContent = tableInfo.name; const description = document.createElement("span"); description.className = "schema-description"; description.textContent = text(tableInfo.description); title.append(name, description); const count = document.createElement("span"); count.className = "meta-label"; count.textContent = `${(tableInfo.columns || []).length} 个字段`; summary.append(title, count); details.append(summary, makeCatalogTable(tableInfo.columns)); tablesSection.appendChild(details); });
    const rulesSection = document.createElement("section"); const rulesHeading = document.createElement("div"); rulesHeading.className = "line-heading"; const rulesTitle = document.createElement("h2"); rulesTitle.textContent = "业务规则"; rulesHeading.appendChild(rulesTitle); rulesSection.appendChild(rulesHeading); const ruleCard = document.createElement("div"); ruleCard.className = "surface rule-list"; (catalog.rules || []).forEach((rule) => { const box = document.createElement("div"); const dt = document.createElement("dt"); dt.textContent = rule.name; const dd = document.createElement("dd"); dd.textContent = rule.definition; box.append(dt, dd); ruleCard.appendChild(box); }); if (!ruleCard.children.length) { const note = document.createElement("p"); note.className = "empty-note"; note.textContent = "暂无规则说明。"; ruleCard.appendChild(note); } rulesSection.appendChild(ruleCard); grid.append(tablesSection, rulesSection); elements.catalogContent.appendChild(grid); elements.catalogStatus.textContent = "数据目录已加载";
  }

  function renderChecks(data) {
    elements.checksContent.replaceChildren(); const passed = Number(data.passed || 0); const total = Number(data.total || (data.cases || []).length); const summary = document.createElement("div"); summary.className = `checks-intro ${passed === total ? "" : "is-failed"}`; const title = document.createElement("h2"); title.textContent = `${passed} / ${total} 个场景通过`; const source = document.createElement("span"); source.className = "source"; source.textContent = text(data.source, "后端已知场景"); summary.append(title, source); elements.checksContent.appendChild(summary);
    (data.cases || []).forEach((testCase) => { const card = document.createElement("article"); card.className = `surface check-case ${testCase.passed ? "" : "failed"}`; const head = document.createElement("div"); head.className = "disclosure-bar"; const question = document.createElement("span"); question.className = "disclosure-title"; question.textContent = text(testCase.question); const stateLabel = document.createElement("span"); stateLabel.className = `case-state ${testCase.passed ? "" : "is-failed"}`; stateLabel.textContent = testCase.passed ? "通过" : "未通过"; head.append(question, stateLabel); card.appendChild(head); const comparison = document.createElement("div"); comparison.className = "comparison"; [["预期", testCase.expected], ["实际", testCase.actual]].forEach(([label, value]) => { const box = document.createElement("div"); const dt = document.createElement("dt"); dt.textContent = label; const pre = document.createElement("pre"); pre.textContent = formatExpected(value); box.append(dt, pre); comparison.appendChild(box); }); card.appendChild(comparison); elements.checksContent.appendChild(card); });
    if (!(data.cases || []).length) { const note = document.createElement("p"); note.className = "notice"; note.textContent = "接口没有返回验收场景。"; elements.checksContent.appendChild(note); }
    elements.checksStatus.textContent = `验收完成，${passed} 个场景通过，共 ${total} 个场景`;
  }

  async function loadCatalog() {
    if (state.catalog) return state.catalog;
    if (state.catalogRequest) return state.catalogRequest;
    elements.catalogStatus.textContent = "正在加载数据目录";
    state.catalogRequest = request("/api/catalog").then((catalog) => {
      renderExamples(Array.isArray(catalog.examples) ? catalog.examples : []);
      renderCatalog(catalog);
      return catalog;
    }).catch((error) => {
      elements.catalogContent.replaceChildren();
      const notice = document.createElement("div"); notice.className = "notice error";
      notice.textContent = `数据目录加载失败：${error.message}`;
      elements.catalogContent.appendChild(notice);
      elements.catalogStatus.textContent = "数据目录加载失败";
      elements.examples.replaceChildren();
      const note = document.createElement("p"); note.className = "subtle"; note.textContent = "示例加载失败。";
      const retry = document.createElement("button"); retry.type = "button"; retry.className = "text-button"; retry.textContent = "重新加载";
      retry.addEventListener("click", () => { state.catalogRequest = null; loadCatalog().catch(() => {}); });
      elements.examples.append(note, retry);
      const other = retry.cloneNode(true);
      other.addEventListener("click", () => { state.catalogRequest = null; loadCatalog().catch(() => {}); });
      notice.appendChild(other);
      return null;
    }).finally(() => { state.catalogRequest = null; });
    return state.catalogRequest;
  }

  async function loadChecks() {
    if (state.checksRequest) return state.checksRequest;
    elements.checksStatus.textContent = "正在运行验收场景";
    elements.checksContent.replaceChildren();
    const working = document.createElement("p"); working.className = "notice working"; working.textContent = "正在运行固定场景…"; elements.checksContent.appendChild(working);
    state.checksRequest = request("/api/checks").then(renderChecks).catch((error) => {
      elements.checksContent.replaceChildren();
      const notice = document.createElement("div"); notice.className = "notice error";
      notice.textContent = `验收场景加载失败：${error.message}`;
      const retry = document.createElement("button"); retry.type = "button"; retry.className = "text-button"; retry.textContent = "重新验收"; retry.addEventListener("click", () => { state.checksRequest = null; loadChecks(); });
      notice.appendChild(retry); elements.checksContent.appendChild(notice); elements.checksStatus.textContent = "验收场景加载失败";
    }).finally(() => { state.checksRequest = null; });
    return state.checksRequest;
  }

  function showView(id, focus = true) {
    const target = document.getElementById(id);
    if (!target?.matches(".view")) return;
    const focusedOnTab = document.activeElement?.matches("[role=tab]") ?? false;
    $$(".view").forEach((view) => { view.hidden = view !== target; });
    $$(".view-nav [role=tab]").forEach((link) => {
      const active = link.getAttribute("href") === `#${id}`;
      link.tabIndex = active ? 0 : -1;
      link.setAttribute("aria-selected", String(active));
      if (active) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
    });
    if (id === "notebook") requestAnimationFrame(resizeChart);
    if (id === "catalog") loadCatalog();
    if (id === "checks") loadChecks();
    if (focus && !focusedOnTab) {
      const title = $("h1", target);
      if (title) title.focus({ preventScroll: true });
      window.scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    }
  }

  $('#preview-query').addEventListener('click', event => runQuery(event, true));
  elements.form.addEventListener("submit", runQuery);
  elements.question.addEventListener("input", () => { elements.question.removeAttribute("aria-invalid"); clearFeedback(); });
  elements.question.addEventListener("keydown", (event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); runQuery(); } });
  const tabs = $$(".view-nav [role=tab]");
  tabs.forEach((tab, i) => tab.addEventListener("keydown", (event) => {
    const count = tabs.length;
    const next = { ArrowRight: (i + 1) % count, ArrowLeft: (i + count - 1) % count, Home: 0, End: count - 1 }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  }));
  elements.runChecks.addEventListener("click", loadChecks);
  window.addEventListener("hashchange", () => { showView(location.hash.slice(1) || "notebook"); });

  const shortcutMod = $("#shortcut-mod"); if (shortcutMod && /Mac|iPhone|iPad/.test(navigator.platform)) shortcutMod.textContent = "⌘";
  const initialView = location.hash.slice(1) || "notebook"; showView(["notebook", "catalog", "checks"].includes(initialView) ? initialView : "notebook", false);
  loadCatalog().catch(() => {});
  if (initialView === 'notebook') runQuery();
})();
