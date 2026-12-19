"use strict";
// Opteryx Playground. Everything that comes back from the server is rendered with
// textContent: cell values and error messages are never parsed as HTML.

(function () {
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };
  const icon = (id, cls) => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "ic " + (cls || ""));
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#" + id);
    svg.appendChild(use);
    return svg;
  };

  // Where "Use your own data" and the sidebar promo go.
  const SIGN_UP_URL = "https://opteryx.app/";
  $$("[data-cta]").forEach((a) => (a.href = SIGN_UP_URL));

  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  $("#run-kbd").textContent = isMac ? "⌘↵" : "Ctrl ↵";
  $$("kbd.mod").forEach((k) => (k.textContent = isMac ? "⌘" : "Ctrl"));
  $("#run").title = "Run (" + (isMac ? "⌘" : "Ctrl") + " + Enter)";

  const DEFAULT_SQL = window.PLAYGROUND_EXAMPLES[0].sql;
  let lastResult = null;
  let controller = null; // AbortController while a query runs
  let errorRange = null;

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
  // #q= is what Share writes (base64url). #sql= takes plain percent-encoded SQL,
  // so docs can link "Try it" to a query without a base64 step.
  const fromHash = () => {
    const raw = location.hash.match(/[#&]sql=([^&]*)/);
    if (raw) {
      try {
        return decodeURIComponent(raw[1]);
      } catch (e) {
        return null;
      }
    }
    const m = location.hash.match(/[#&]q=([^&]*)/);
    return m ? decode(m[1]) : null;
  };
  let hashTimer = null;
  const saveHash = (text) => {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(() => history.replaceState(null, "", "#q=" + encode(text)), 300);
  };

  // ---- editor --------------------------------------------------------------
  let loadedText = fromHash() || DEFAULT_SQL; // what the editor last loaded; edits past it are "unsaved"
  const editor = window.PlaygroundEditor.create($("#editor"), {
    doc: loadedText,
    onRun: () => run(),
    onChange: (text) => {
      saveHash(text);
      fitEditor();
    },
    onEscape: () => (controller ? (stop(), true) : false),
  });
  const load = (text) => {
    loadedText = text;
    editor.setValue(text);
  };
  window.addEventListener("hashchange", () => {
    const text = fromHash();
    if (text !== null && text !== editor.getValue()) load(text);
  });

  // The editor card sizes to its content, between 150px and 40% of the work area,
  // until the person drags the splitter.
  let userHeight = null;
  function fitEditor() {
    if (window.matchMedia("(max-width: 700px)").matches) return;
    const card = $("#editor-card");
    const work = $(".work").getBoundingClientRect().height;
    if (userHeight !== null) {
      card.style.height = Math.max(150, Math.min(userHeight, work - 140)) + "px";
      return;
    }
    const lines = editor.view.state.doc.lines;
    const want = 52 + lines * 26 + 24;
    card.style.height = Math.max(150, Math.min(want, Math.floor(work * 0.4))) + "px";
  }
  window.addEventListener("resize", fitEditor);

  // ---- toast and announcements ----------------------------------------------
  let toastTimer = null;
  function toast(text) {
    let t = $(".toast");
    if (!t) document.body.appendChild((t = el("div", "toast")));
    t.textContent = text;
    t.setAttribute("role", "status");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.remove(), 1600);
  }
  const announce = (text) => ($("#announce").textContent = text);

  // ---- tabs ----------------------------------------------------------------
  const tabs = $$('[role="tab"]');
  function selectTab(tab) {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute("aria-selected", on);
      t.tabIndex = on ? 0 : -1;
      $("#" + t.getAttribute("aria-controls")).hidden = !on;
    });
  }
  tabs.forEach((t, i) => {
    t.addEventListener("click", () => selectTab(t));
    t.addEventListener("keydown", (e) => {
      const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!d) return;
      const next = tabs[(i + d + tabs.length) % tabs.length];
      selectTab(next);
      next.focus();
    });
  });

  // ---- sidebar overlay (700–1100px and below) and the header menu -------------
  const setSidebar = (open) => {
    document.body.classList.toggle("sidebar-open", open);
    $("#open-sidebar").setAttribute("aria-expanded", open);
    $("#scrim").hidden = !open;
    if (open) $("#catalog-filter").focus();
  };
  const overlayMode = () => window.matchMedia("(max-width: 1100px)").matches;
  $("#open-sidebar").addEventListener("click", () => setSidebar(true));
  $("#close-sidebar").addEventListener("click", () => setSidebar(false));
  $("#scrim").addEventListener("click", () => setSidebar(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.body.classList.contains("sidebar-open")) setSidebar(false);
  });
  const closeOverlayIfNeeded = () => overlayMode() && setSidebar(false);

  $("#nav-toggle").addEventListener("click", () => {
    const open = !$("#site-nav").classList.contains("open");
    $("#site-nav").classList.toggle("open", open);
    $("#nav-toggle").setAttribute("aria-expanded", open);
  });

  // ---- small, safe rendering of the engine's markdown-ish messages ----------
  function richText(parent, text) {
    // `code`, **bold** and *emphasis* only; everything else is literal text.
    const parts = String(text).split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith("`") && part.endsWith("`")) parent.appendChild(el("code", null, part.slice(1, -1)));
      else if (part.startsWith("**") && part.endsWith("**")) parent.appendChild(el("strong", null, part.slice(2, -2)));
      else if (part.length > 2 && part.startsWith("*") && part.endsWith("*")) parent.appendChild(el("code", null, part.slice(1, -1)));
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

  // ---- status row ------------------------------------------------------------
  function setStatus(state, stats) {
    const s = $("#status");
    s.textContent = "";
    if (state === "running") {
      const st = el("span", "state running");
      st.appendChild(el("span", "spinner"));
      st.appendChild(document.createTextNode("Running…"));
      s.appendChild(st);
    } else if (state === "done" || state === "error") {
      const st = el("span", "state " + state);
      st.appendChild(icon(state === "done" ? "i-check" : "i-error"));
      st.appendChild(document.createTextNode(state === "done" ? "Done" : "Error"));
      s.appendChild(st);
    } else if (state === "stopped") {
      s.appendChild(el("span", "muted", "Stopped."));
    }
    for (const [value, label] of stats || []) {
      const p = el("span", "stat");
      p.appendChild(el("b", null, value));
      p.appendChild(document.createTextNode(label));
      s.appendChild(p);
    }
  }
  const setResultActions = (on) => ($("#copy-btn").disabled = $("#download").disabled = !on);

  // ---- running -------------------------------------------------------------
  function setRunning(on) {
    const btn = $("#run");
    btn.classList.toggle("running", on);
    btn.querySelector(".run-icon").textContent = "";
    if (on) {
      btn.querySelector(".run-icon").appendChild(el("span", "spinner"));
      btn.querySelector(".run-text").textContent = "Running…";
      btn.querySelector(".kbd").textContent = "Esc";
      btn.title = "Stop (Esc)";
      btn.setAttribute("aria-label", "Stop the running query");
    } else {
      btn.querySelector(".run-icon").appendChild(icon("i-play"));
      btn.querySelector(".run-text").textContent = "Run";
      btn.querySelector(".kbd").textContent = isMac ? "⌘↵" : "Ctrl ↵";
      btn.title = "Run (" + (isMac ? "⌘" : "Ctrl") + " + Enter)";
      btn.removeAttribute("aria-label");
    }
  }
  function stop() {
    if (controller) controller.abort();
  }

  async function run() {
    if (controller) return;
    const { sql, offset } = editor.getRunnable();
    if (!sql.trim()) return;
    editor.markError(null);
    errorRange = null;
    controller = new AbortController();
    setRunning(true);
    setStatus("running");
    announce("Query running");
    const started = performance.now();
    let response, body;
    try {
      response = await fetch("api/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sql }),
        signal: controller.signal,
      });
      body = await response.json().catch(() => ({ error: "The server sent something unexpected (" + response.status + ")." }));
    } catch (e) {
      if (e.name === "AbortError") {
        controller = null;
        setRunning(false);
        setStatus("stopped");
        announce("Query stopped");
        return;
      }
      body = { error: "Could not reach the playground: " + e.message };
      response = { ok: false, status: 0, headers: new Headers() };
    } finally {
      controller = null;
      setRunning(false);
    }
    const roundTrip = performance.now() - started;
    if (response.ok) showResult(body, roundTrip);
    else showError(body, response, offset, roundTrip);
  }

  function showResult(body, roundTrip) {
    lastResult = body;
    const output = $("#output");
    output.textContent = "";
    output.scrollTop = output.scrollLeft = 0;
    const shown = body.rows.length;
    const stats = [
      [body.row_count.toLocaleString(), body.row_count === 1 ? "row" : "rows"],
      [fmtMs(body.elapsed_ms), "in the engine"],
      [fmtMs(roundTrip), "round trip"],
    ];
    if (body.bytes_processed) stats.push([fmtBytes(body.bytes_processed), "processed"]);
    setStatus("done", stats);
    setResultActions(shown > 0);
    announce("Query finished, " + body.row_count.toLocaleString() + (body.row_count === 1 ? " row" : " rows"));

    if (body.truncated) {
      output.appendChild(
        el("div", "notice", `Showing the first ${shown.toLocaleString()} of ${body.row_count.toLocaleString()} rows. Add a LIMIT, or aggregate, to see the part you need.`)
      );
    }
    if (!body.columns.length || !shown) {
      output.appendChild(el("div", "empty", "The query ran and returned no rows."));
      return;
    }

    const table = el("table", "grid");
    const numeric = body.columns.map((c) => /INT|FLOAT|DOUBLE|DECIMAL|NUMERIC/i.test(c.type));
    const head = table.createTHead().insertRow();
    const rn = el("th", "rownum");
    rn.appendChild(el("span", "sr-only", "Row"));
    head.appendChild(rn);
    body.columns.forEach((c, j) => {
      const th = el("th", numeric[j] ? "num" : null, c.name);
      th.scope = "col";
      th.appendChild(el("span", "type", c.type));
      head.appendChild(th);
    });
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
          if (text.length > 40) td.title = text;
        }
        tr.appendChild(td);
      });
    });
    output.appendChild(table);
  }

  function showError(body, response, offset, roundTrip) {
    lastResult = null;
    setResultActions(false);
    const titles = {
      408: "The query ran out of time",
      413: "The query is over a playground limit",
      429: "Too many queries",
      503: "The playground is busy",
    };
    setStatus("error", [[fmtMs(roundTrip), "round trip"]]);
    announce("Query failed");
    const output = $("#output");
    output.textContent = "";
    const box = el("div", "error-panel");
    box.setAttribute("role", "alert");
    box.appendChild(el("div", "title", titles[response.status] || "Query failed"));
    const message = el("div", "message");
    richText(message, body.error || body.detail || "Unknown error.");
    box.appendChild(message);
    const retry = response.headers && response.headers.get && response.headers.get("Retry-After");
    if (retry) box.appendChild(el("div", "extra", "Try again in " + retry + " s."));

    const p = body.position;
    if (p && p.start_line) {
      // The engine's position is within the text that ran; shift by where the selection started.
      const text = editor.getValue();
      const before = text.slice(0, offset);
      const lineShift = (before.match(/\n/g) || []).length;
      const colShift = offset - (before.lastIndexOf("\n") + 1);
      const from = editor.lineColToOffset(p.start_line + lineShift, p.start_column + (p.start_line === 1 ? colShift : 0));
      const to = editor.lineColToOffset(p.end_line + lineShift, p.end_column + (p.end_line === 1 ? colShift : 0));
      if (from !== null) {
        errorRange = [from, to !== null ? to : from];
        editor.markError(errorRange[0], errorRange[1]);
        const jump = el("button", "jump", "Show in editor (line " + (p.start_line + lineShift) + ")");
        jump.addEventListener("click", () => editor.select(errorRange[0], errorRange[0]));
        box.appendChild(jump);
      }
    }
    output.appendChild(box);
  }

  // ---- copy and download -------------------------------------------------------
  const cellText = (v) => (v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
  function serialise(kind) {
    const { columns, rows } = lastResult;
    const names = columns.map((c) => c.name);
    if (kind === "json") return JSON.stringify(rows.map((r) => Object.fromEntries(names.map((n, i) => [n, r[i]]))), null, 2);
    if (kind === "md") {
      const esc = (s) => s.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
      const lines = ["| " + names.map(esc).join(" | ") + " |", "|" + names.map(() => " --- |").join("")];
      for (const r of rows) lines.push("| " + r.map((v) => esc(v === null ? "null" : cellText(v))).join(" | ") + " |");
      return lines.join("\n");
    }
    const sep = kind === "tsv" ? "\t" : ",";
    const cell = (v) => {
      let s = cellText(v);
      if (sep === "," && /[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
      if (sep === "\t") s = s.replace(/[\t\n\r]/g, " ");
      return s;
    };
    return [names.map(cell).join(sep), ...rows.map((r) => r.map(cell).join(sep))].join("\n");
  }
  const LABELS = { csv: "CSV", tsv: "TSV", md: "Markdown", json: "JSON" };

  const copyBtn = $("#copy-btn");
  const copyMenu = $("#copy-menu");
  const setMenu = (open) => {
    copyMenu.hidden = !open;
    copyBtn.setAttribute("aria-expanded", open);
    if (open) copyMenu.querySelector("button").focus();
  };
  copyBtn.addEventListener("click", (e) => (e.stopPropagation(), setMenu(copyMenu.hidden)));
  document.addEventListener("click", (e) => !copyMenu.contains(e.target) && setMenu(false));
  copyMenu.addEventListener("keydown", (e) => {
    const items = $$("#copy-menu button");
    const i = items.indexOf(document.activeElement);
    if (e.key === "Escape") setMenu(false), copyBtn.focus();
    if (e.key === "ArrowDown") e.preventDefault(), items[(i + 1) % items.length].focus();
    if (e.key === "ArrowUp") e.preventDefault(), items[(i - 1 + items.length) % items.length].focus();
  });
  $$("#copy-menu button").forEach((b) =>
    b.addEventListener("click", () => {
      setMenu(false);
      if (!lastResult) return;
      navigator.clipboard.writeText(serialise(b.dataset.copy)).then(
        () => toast("Copied as " + LABELS[b.dataset.copy]),
        () => toast("The browser did not allow copying")
      );
    })
  );
  $("#download").title = "Download the rows shown as CSV";
  $("#download").addEventListener("click", () => {
    if (!lastResult) return;
    const blob = new Blob([serialise("csv") + "\n"], { type: "text/csv" });
    const a = el("a");
    a.href = URL.createObjectURL(blob);
    a.download = "opteryx-playground.csv";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => (URL.revokeObjectURL(a.href), a.remove()), 0);
  });

  // ---- toolbar ----------------------------------------------------------------
  $("#run").addEventListener("click", () => (controller ? stop() : run()));
  $("#format").addEventListener("click", () => {
    if (!editor.format()) toast("Format could not read this query");
  });
  $("#share").addEventListener("click", () => {
    history.replaceState(null, "", "#q=" + encode(editor.getValue()));
    navigator.clipboard.writeText(location.href).then(
      () => toast("Link copied"),
      () => toast("Copy the link from the address bar")
    );
  });

  // Replace the editor's text, asking first if it holds edits that would be lost.
  function replaceQuery(text) {
    const current = editor.getValue();
    if (current.trim() && current !== loadedText && current !== text) {
      if (!window.confirm("Replace the query in the editor? Your changes will be lost.")) return false;
    }
    load(text);
    userHeight = null;
    fitEditor();
    return true;
  }

  // ---- examples --------------------------------------------------------------
  const exampleList = $("#examples");
  for (const ex of window.PLAYGROUND_EXAMPLES) {
    const li = el("li");
    const b = el("button");
    b.appendChild(el("div", "ex-title", ex.title));
    if (ex.description) b.appendChild(el("div", "ex-desc", ex.description));
    b.addEventListener("click", () => {
      if (replaceQuery(ex.sql)) {
        closeOverlayIfNeeded();
        run();
      }
    });
    li.appendChild(b);
    exampleList.appendChild(li);
  }

  // The intro in the empty results pane links to examples by title.
  $$("[data-example]").forEach((b) => {
    const ex = window.PLAYGROUND_EXAMPLES.find((e) => e.title === b.dataset.example);
    if (!ex) return;
    b.addEventListener("click", () => {
      if (replaceQuery(ex.sql)) run();
    });
  });

  // ---- datasets ----------------------------------------------------------------
  let datasets = [];
  const openTables = new Set();
  const showAll = new Set();
  const COLS_SHOWN = 8;

  function highlighted(cls, text, f) {
    const span = el("span", cls);
    const i = f ? text.toLowerCase().indexOf(f) : -1;
    if (i < 0) span.textContent = text;
    else {
      span.appendChild(document.createTextNode(text.slice(0, i)));
      span.appendChild(el("mark", null, text.slice(i, i + f.length)));
      span.appendChild(document.createTextNode(text.slice(i + f.length)));
    }
    return span;
  }

  function renderCatalog() {
    const f = $("#catalog-filter").value.trim().toLowerCase();
    const tree = $("#catalog-tree");
    tree.textContent = "";
    const groups = new Map();
    for (const d of datasets) {
      const short = d.name.split(".").pop();
      const nameHit = !f || short.toLowerCase().includes(f);
      const cols = nameHit ? d.columns : d.columns.filter((c) => c.name.toLowerCase().includes(f));
      if (!nameHit && !cols.length) continue;
      const ns = d.name.split(".").slice(0, -1).join(".");
      if (!groups.has(ns)) groups.set(ns, []);
      groups.get(ns).push({ d, short, cols, open: openTables.has(d.name) || (!!f && !nameHit) });
    }
    if (!groups.size) {
      tree.appendChild(el("p", "muted", datasets.length ? "Nothing matches." : "No datasets found."));
      return;
    }
    for (const [ns, items] of groups) {
      tree.appendChild(el("div", "schema", ns));
      for (const { d, short, cols, open } of items) {
        const node = el("div", "tbl" + (open ? " open" : ""));
        const row = el("div", "tbl-row");
        row.setAttribute("role", "button");
        row.tabIndex = 0;
        row.setAttribute("aria-expanded", open);
        row.title = d.name;
        row.appendChild(icon("i-caret", "caret"));
        row.appendChild(icon("i-table", "ticon"));
        row.appendChild(highlighted("tname", short, f));
        const toggle = () => {
          if (openTables.has(d.name)) openTables.delete(d.name);
          else openTables.add(d.name);
          renderCatalog();
          const again = $$(".tbl-row").find((r) => r.title === d.name);
          if (again) again.focus();
        };
        row.addEventListener("click", toggle);
        row.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle()));
        if (open) {
          const q = el("button", "query-link", "Query");
          q.title = "SELECT * FROM " + d.name + " LIMIT 100";
          q.addEventListener("click", (e) => {
            e.stopPropagation();
            if (replaceQuery("SELECT *\nFROM " + d.name + "\nLIMIT 100")) {
              closeOverlayIfNeeded();
              run();
            }
          });
          row.appendChild(q);
        }
        node.appendChild(row);

        const list = el("div", "cols");
        const limit = showAll.has(d.name) || f ? cols.length : COLS_SHOWN;
        for (const c of cols.slice(0, limit)) {
          const cr = el("button", "col");
          cr.appendChild(highlighted("cname", c.name, f));
          cr.appendChild(el("span", "ctype", c.type));
          cr.title = "Insert " + c.name;
          cr.addEventListener("click", () => editor.insert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.name) ? c.name : '"' + c.name + '"'));
          list.appendChild(cr);
        }
        if (cols.length > limit) {
          const more = el("button", "show-all", "Show all columns (" + cols.length + ")");
          more.addEventListener("click", () => (showAll.add(d.name), renderCatalog()));
          list.appendChild(more);
        }
        node.appendChild(list);
        tree.appendChild(node);
      }
    }
  }
  $("#catalog-filter").addEventListener("input", renderCatalog);

  // ---- help: functions + limits ---------------------------------------------
  let functions = [];
  function renderFunctions(filter) {
    const box = $("#functions");
    box.textContent = "";
    const f = (filter || "").toLowerCase();
    const shown = functions.filter((fn) => !f || fn.name.toLowerCase().includes(f) || (fn.summary || "").toLowerCase().includes(f));
    if (!shown.length) box.appendChild(el("p", "muted", "No functions match."));
    for (const fn of shown) {
      const row = el("div", "fn");
      row.appendChild(el("span", "fname", fn.name));
      if (fn.kind) row.appendChild(el("span", "kind", fn.kind));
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
      renderCatalog();
    } else $("#catalog-tree").textContent = "The datasets could not be loaded. Queries still work.";
    if (f.status === "fulfilled") {
      functions = f.value;
      renderFunctions("");
    } else $("#functions").textContent = "The function list could not be loaded.";
    editor.setCatalog(datasets, functions);
    if (l.status === "fulfilled") {
      const v = l.value;
      const items = [
        `Each query may run for ${v.timeout_s} seconds and process up to ${fmtBytes(v.max_bytes)}.`,
        `Results over ${v.max_rows.toLocaleString()} rows are refused; the first ${v.response_rows.toLocaleString()} rows are shown.`,
        `Up to ${v.rate_per_minute} queries a minute, one at a time.`,
        "Read-only, one statement at a time.",
      ];
      const ul = $("#limits");
      items.forEach((t) => ul.appendChild(el("li", null, t)));
    }
  });

  // ---- resizable editor ------------------------------------------------------
  const splitter = $("#splitter");
  const card = $("#editor-card");
  splitter.addEventListener("pointerdown", (e) => {
    const top = card.getBoundingClientRect().top;
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add("dragging");
    const move = (ev) => {
      userHeight = ev.clientY - top - 8;
      fitEditor();
    };
    const up = () => {
      splitter.classList.remove("dragging");
      splitter.removeEventListener("pointermove", move);
      splitter.removeEventListener("pointerup", up);
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", up);
  });
  splitter.addEventListener("keydown", (e) => {
    const d = e.key === "ArrowUp" ? -26 : e.key === "ArrowDown" ? 26 : 0;
    if (!d) return;
    e.preventDefault();
    userHeight = card.getBoundingClientRect().height + d;
    fitEditor();
  });

  fitEditor();
  editor.focus();
})();
