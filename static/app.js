"use strict";
// Opteryx Playground. Everything that comes back from the server is rendered with
// textContent: cell values and error messages are never parsed as HTML.

(function () {
  const $ = (sel) => document.querySelector(sel);
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };

  const DEFAULT_SQL = window.PLAYGROUND_EXAMPLES[0].sql;
  let lastResult = null;
  let running = false;

  // ---- the query lives in the URL fragment --------------------------------
  const encode = (text) => {
    const bytes = new TextEncoder().encode(text);
    let bin = "";
    bytes.forEach((b) => (bin += String.fromCharCode(b)));
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const decode = (b64) => {
    try {
      const bin = atob(b64.replace(/-/g, "+").replace(/_/g, "/"));
      return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    } catch (e) {
      return null;
    }
  };
  const fromHash = () => {
    const m = location.hash.match(/[#&]q=([^&]*)/);
    return m ? decode(m[1]) : null;
  };
  let hashTimer = null;
  const saveHash = (text) => {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(() => history.replaceState(null, "", "#q=" + encode(text)), 300);
  };

  // ---- editor --------------------------------------------------------------
  const editor = window.PlaygroundEditor.create($("#editor"), {
    doc: fromHash() || DEFAULT_SQL,
    onRun: () => run(),
    onChange: saveHash,
  });
  window.addEventListener("hashchange", () => {
    const text = fromHash();
    if (text !== null && text !== editor.getValue()) editor.setValue(text);
  });

  // ---- tabs ----------------------------------------------------------------
  document.querySelectorAll(".tabs button").forEach((btn) =>
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("hidden", p.id !== "panel-" + btn.dataset.tab));
    })
  );

  // ---- small, safe rendering of the engine's markdown-ish messages ----------
  function richText(parent, text) {
    // `code` and **bold** only; everything else is literal text.
    const parts = String(text).split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith("`") && part.endsWith("`")) parent.appendChild(el("code", null, part.slice(1, -1)));
      else if (part.startsWith("**") && part.endsWith("**")) parent.appendChild(el("strong", null, part.slice(2, -2)));
      else if (part.length > 2 && part.startsWith("*") && part.endsWith("*")) parent.appendChild(el("em", null, part.slice(1, -1)));
      else parent.appendChild(document.createTextNode(part));
    }
  }

  const fmtBytes = (n) => {
    if (!n) return "0 B";
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) (n /= 1024), i++;
    return (i ? n.toFixed(1) : n) + " " + units[i];
  };
  const fmtMs = (ms) => (ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(2) + " s");

  // ---- running -------------------------------------------------------------
  async function run() {
    if (running) return;
    const { sql, offset } = editor.getRunnable();
    if (!sql.trim()) return;
    running = true;
    $("#run").disabled = true;
    const status = $("#status");
    status.textContent = "";
    status.appendChild(el("span", "spinner"));
    status.appendChild(document.createTextNode("Running…"));
    const started = performance.now();
    let response, body;
    try {
      response = await fetch("api/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sql }),
      });
      body = await response.json().catch(() => ({ error: "The server sent something unexpected (" + response.status + ")." }));
    } catch (e) {
      body = { error: "Could not reach the playground: " + e.message };
      response = { ok: false, status: 0, headers: new Headers() };
    } finally {
      running = false;
      $("#run").disabled = false;
    }
    const roundTrip = performance.now() - started;
    if (response.ok) showResult(body, roundTrip);
    else showError(body, response, offset);
  }

  function showResult(body, roundTrip) {
    lastResult = body;
    const output = $("#output");
    output.textContent = "";
    const shown = body.rows.length;
    const parts = [
      body.row_count.toLocaleString() + (body.row_count === 1 ? " row" : " rows"),
      fmtMs(body.elapsed_ms) + " in the engine",
      fmtMs(roundTrip) + " round trip",
    ];
    if (body.bytes_processed) parts.push(fmtBytes(body.bytes_processed) + " processed");
    $("#status").textContent = parts.join(" · ");
    $("#copy-csv").disabled = $("#copy-tsv").disabled = !shown;

    if (body.truncated) {
      output.appendChild(
        el("div", "notice", `Showing the first ${shown.toLocaleString()} of ${body.row_count.toLocaleString()} rows. Add a LIMIT, or aggregate, to see the part you need.`)
      );
    }
    if (!body.columns.length) {
      output.appendChild(el("div", "empty muted", "The statement returned no columns."));
      return;
    }

    const table = el("table", "grid");
    const head = table.createTHead().insertRow();
    head.appendChild(el("th", "rownum", "#"));
    for (const c of body.columns) {
      const th = el("th", null, c.name);
      th.appendChild(el("span", "type", c.type));
      head.appendChild(th);
    }
    const numeric = body.columns.map((c) => /INT|FLOAT|DOUBLE|DECIMAL|NUMERIC/i.test(c.type));
    const tbody = table.createTBody();
    body.rows.forEach((row, i) => {
      const tr = tbody.insertRow();
      tr.appendChild(el("td", "rownum", i + 1));
      row.forEach((value, j) => {
        let td;
        if (value === null) td = el("td", "null", "null");
        else {
          const text = typeof value === "object" ? JSON.stringify(value) : String(value);
          td = el("td", numeric[j] ? "num" : null, text);
          if (text.length > 60) td.title = text;
        }
        tr.appendChild(td);
      });
    });
    output.appendChild(table);
    if (!shown) output.appendChild(el("div", "empty muted", "No rows."));
  }

  function showError(body, response, offset) {
    lastResult = null;
    $("#copy-csv").disabled = $("#copy-tsv").disabled = true;
    const titles = {
      400: "The query could not run",
      408: "Time limit reached",
      413: "Over a playground limit",
      429: "Too many queries",
      503: "Busy",
    };
    $("#status").textContent = titles[response.status] || "Error";
    const output = $("#output");
    output.textContent = "";
    const box = el("div", "error");
    box.appendChild(el("div", "title", titles[response.status] || "Something went wrong"));
    const message = el("div");
    richText(message, body.error || body.detail || "Unknown error.");
    box.appendChild(message);
    const retry = response.headers && response.headers.get && response.headers.get("Retry-After");
    if (retry) box.appendChild(el("div", "muted", "Try again in " + retry + "s."));
    output.appendChild(box);

    const p = body.position;
    if (p && p.start_line) {
      // The engine's position is within the text that ran; shift by where the selection started.
      const runText = editor.getValue();
      const before = runText.slice(0, offset);
      const lineShift = (before.match(/\n/g) || []).length;
      const colShift = lineShift === 0 ? offset : 0;
      const from = editor.lineColToOffset(p.start_line + lineShift, p.start_column + (p.start_line === 1 ? colShift : 0));
      const to = editor.lineColToOffset(p.end_line + lineShift, p.end_column + (p.end_line === 1 ? colShift : 0));
      if (from !== null) editor.select(from, to !== null ? to : from);
    }
  }

  // ---- copy ----------------------------------------------------------------
  function copyAs(sep) {
    if (!lastResult) return;
    const cell = (v) => {
      if (v === null) return "";
      let s = typeof v === "object" ? JSON.stringify(v) : String(v);
      if (sep === "," && /[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
      if (sep === "\t") s = s.replace(/[\t\n\r]/g, " ");
      return s;
    };
    const lines = [lastResult.columns.map((c) => cell(c.name)).join(sep)];
    for (const row of lastResult.rows) lines.push(row.map(cell).join(sep));
    navigator.clipboard.writeText(lines.join("\n")).then(() => flash(sep === "," ? "#copy-csv" : "#copy-tsv"));
  }
  function flash(sel, text = "Copied") {
    const b = $(sel);
    const old = b.textContent;
    b.textContent = text;
    setTimeout(() => (b.textContent = old), 1200);
  }
  $("#copy-csv").addEventListener("click", () => copyAs(","));
  $("#copy-tsv").addEventListener("click", () => copyAs("\t"));
  $("#run").addEventListener("click", () => run());
  $("#share").addEventListener("click", () => {
    history.replaceState(null, "", "#q=" + encode(editor.getValue()));
    navigator.clipboard.writeText(location.href).then(() => flash("#share", "Link copied"));
  });

  // ---- examples --------------------------------------------------------------
  const exampleList = $("#examples");
  for (const ex of window.PLAYGROUND_EXAMPLES) {
    const li = el("li");
    li.appendChild(el("div", "title", ex.title));
    li.appendChild(el("pre", null, ex.sql));
    li.addEventListener("click", () => {
      editor.setValue(ex.sql);
      run();
    });
    exampleList.appendChild(li);
  }

  // ---- catalog -------------------------------------------------------------
  let datasets = [];
  function renderCatalog(filter) {
    const tree = $("#catalog-tree");
    tree.textContent = "";
    const f = (filter || "").toLowerCase();
    const groups = new Map();
    for (const d of datasets) {
      const cols = f && !d.name.toLowerCase().includes(f) ? d.columns.filter((c) => c.name.toLowerCase().includes(f)) : d.columns;
      if (f && !d.name.toLowerCase().includes(f) && !cols.length) continue;
      const ns = d.name.split(".").slice(0, -1).join(".");
      if (!groups.has(ns)) groups.set(ns, []);
      groups.get(ns).push({ d, cols, open: !!f && !d.name.toLowerCase().includes(f) });
    }
    if (!groups.size) {
      tree.appendChild(el("p", "muted pad", datasets.length ? "Nothing matches." : "No tables found."));
      return;
    }
    for (const [ns, items] of groups) {
      const group = el("div", "group");
      group.appendChild(el("div", "label", ns));
      for (const { d, cols, open } of items) {
        const node = el("div", "table" + (open ? " open" : ""));
        const row = el("div", "row");
        row.appendChild(el("span", "caret", "▸"));
        const name = el("span", "name", d.name.split(".").pop());
        name.title = d.name + " — click to expand, double-click to insert";
        row.appendChild(name);
        const ins = el("button", "small", "insert");
        ins.title = "Insert " + d.name;
        ins.addEventListener("click", (e) => (e.stopPropagation(), editor.insert(d.name)));
        const prev = el("button", "small", "preview");
        prev.title = "SELECT * FROM " + d.name + " LIMIT 100";
        prev.addEventListener("click", (e) => {
          e.stopPropagation();
          editor.setValue("SELECT *\nFROM " + d.name + "\nLIMIT 100");
          run();
        });
        row.appendChild(ins);
        row.appendChild(prev);
        row.addEventListener("click", () => node.classList.toggle("open"));
        row.addEventListener("dblclick", () => editor.insert(d.name));
        node.appendChild(row);
        const colList = el("div", "columns");
        for (const c of cols) {
          const cr = el("div", "column");
          cr.appendChild(el("span", null, c.name));
          cr.appendChild(el("span", "type", c.type));
          cr.title = "Insert " + c.name;
          cr.addEventListener("click", () => editor.insert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.name) ? c.name : '"' + c.name + '"'));
          colList.appendChild(cr);
        }
        node.appendChild(colList);
        group.appendChild(node);
      }
      tree.appendChild(group);
    }
  }
  $("#catalog-filter").addEventListener("input", (e) => renderCatalog(e.target.value));

  // ---- help: functions + limits ---------------------------------------------
  let functions = [];
  function renderFunctions(filter) {
    const box = $("#functions");
    box.textContent = "";
    const f = (filter || "").toLowerCase();
    const shown = functions.filter((fn) => !f || fn.name.toLowerCase().includes(f) || (fn.summary || "").toLowerCase().includes(f));
    if (!shown.length) box.appendChild(el("p", "muted pad", "No functions match."));
    for (const fn of shown) {
      const row = el("div", "fn");
      const head = el("div", "head");
      head.appendChild(el("span", "fname", fn.name));
      head.appendChild(el("span", "kind", fn.kind));
      row.appendChild(head);
      if (fn.summary) row.appendChild(el("div", "summary", fn.summary));
      row.title = "Insert " + fn.name + "()";
      row.addEventListener("click", () => editor.insert(fn.name + "("));
      box.appendChild(row);
    }
  }
  $("#fn-filter").addEventListener("input", (e) => renderFunctions(e.target.value));

  async function getJSON(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(url + " " + r.status);
    return r.json();
  }
  Promise.allSettled([getJSON("api/datasets"), getJSON("api/functions"), getJSON("api/limits")]).then(([d, f, l]) => {
    if (d.status === "fulfilled") {
      datasets = d.value;
      renderCatalog("");
    } else $("#catalog-tree").textContent = "The catalog could not be loaded. Queries still work.";
    if (f.status === "fulfilled") {
      functions = f.value;
      renderFunctions("");
    } else $("#functions").textContent = "The function list could not be loaded.";
    editor.setCatalog(datasets, functions);
    if (l.status === "fulfilled") {
      const v = l.value;
      const items = [
        `Each query may run for ${v.timeout_s} seconds.`,
        `Each query may process up to ${fmtBytes(v.max_bytes)}.`,
        `Results over ${v.max_rows.toLocaleString()} rows are refused; the first ${v.response_rows.toLocaleString()} rows are shown.`,
        `Up to ${v.rate_per_minute} queries a minute, one at a time.`,
        "Read-only, one statement at a time. Files and URLs (READ_*) can't be read.",
      ];
      const ul = $("#limits");
      items.forEach((t) => ul.appendChild(el("li", null, t)));
    }
  });

  // ---- resizable editor ------------------------------------------------------
  const splitter = $("#splitter");
  splitter.addEventListener("pointerdown", (e) => {
    const work = $(".work").getBoundingClientRect();
    const ed = $("#editor");
    splitter.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const h = Math.max(90, Math.min(work.height - 120, ev.clientY - work.top));
      ed.style.height = h + "px";
    };
    const up = () => {
      splitter.removeEventListener("pointermove", move);
      splitter.removeEventListener("pointerup", up);
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", up);
  });

  editor.focus();
})();
