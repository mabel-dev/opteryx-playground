// Entry point for static/vendor/editor.js. Exposes window.PlaygroundEditor.
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { EditorState, Compartment, Prec } from "@codemirror/state";
import { basicSetup } from "codemirror";
import { sql, SQLDialect, StandardSQL } from "@codemirror/lang-sql";
import { indentWithTab } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

const EXTRA_KEYWORDS =
  "ilike rlike similar any all explain describe show columns functions extended full " +
  "unnest generate_series fake for dates between in contains semi anti qualify " +
  "interval date time timestamp array struct varchar int64 float64 bool boolean blob";

const OpteryxSQL = SQLDialect.define({
  ...StandardSQL.spec,
  keywords: StandardSQL.spec.keywords + " " + EXTRA_KEYWORDS,
  identifierQuotes: '"`',
  specialVar: "@$",
});

const highlight = HighlightStyle.define([
  { tag: t.keyword, color: "var(--syn-keyword)", fontWeight: "600" },
  { tag: [t.string, t.special(t.string)], color: "var(--syn-string)" },
  { tag: [t.number, t.bool, t.null], color: "var(--syn-number)" },
  { tag: t.comment, color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [t.operator, t.punctuation], color: "var(--syn-operator)" },
  { tag: [t.typeName, t.standard(t.name)], color: "var(--syn-type)" },
  { tag: [t.special(t.name), t.variableName], color: "var(--fg)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "14px", backgroundColor: "var(--editor-bg)", color: "var(--fg)" },
  ".cm-content": { fontFamily: "var(--mono)", caretColor: "var(--accent)" },
  ".cm-gutters": { backgroundColor: "var(--editor-bg)", color: "var(--muted)", border: "none" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--active-line)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--selection) !important",
  },
  ".cm-cursor": { borderLeftColor: "var(--accent)" },
  ".cm-tooltip": { backgroundColor: "var(--panel)", border: "1px solid var(--border)", color: "var(--fg)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--accent)", color: "#fff" },
  ".cm-completionInfo": { maxWidth: "360px", fontFamily: "var(--sans)", fontSize: "12px" },
  ".cm-error-mark": { textDecoration: "underline wavy var(--danger)", textUnderlineOffset: "3px" },
});

// Build lang-sql's schema from the catalog: nested {workspace: {namespace: {table: [cols]}}}
// so both `stars` and `public.astronomy.stars` complete, and columns come after `alias.`.
function schemaFrom(datasets) {
  const nested = {};
  for (const d of datasets) {
    const parts = d.name.split(".");
    let node = nested;
    for (const p of parts.slice(0, -1)) node = node[p] = node[p] || {};
    node[parts[parts.length - 1]] = d.columns.map((c) => ({ label: c.name, type: "property", detail: c.type }));
  }
  return nested;
}

function functionCompletions(functions) {
  const options = functions.map((f) => ({
    label: f.name,
    type: f.kind === "aggregate" ? "method" : "function",
    detail: f.kind,
    info: f.summary,
    apply: f.name + "(",
    boost: -1,
  }));
  return (context) => {
    const word = context.matchBefore(/[A-Za-z_][A-Za-z0-9_]*/);
    if (!word || (word.from === word.to && !context.explicit)) return null;
    const before = context.state.sliceDoc(word.from - 1, word.from);
    if (before === ".") return null; // after a dot it is a column or table
    return { from: word.from, options, validFor: /^[A-Za-z0-9_]*$/ };
  };
}

// Columns of the tables the statement mentions, by alias. lang-sql's own column
// completion does not follow aliases on three-part names, so this source does:
// `p.` after `FROM public.astronomy.planets AS p` offers planets' columns, and a
// bare word offers the columns of every table in the statement.
const RESERVED_AFTER_TABLE = new Set(
  "where join left right inner outer full cross on using group order limit having union except intersect natural semi anti for with as".split(" ")
);

function tablesInStatement(text, byName) {
  const found = [];
  const re = /\b(?:FROM|JOIN)\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_][\w$]*)*)(?:\s+(?:AS\s+)?([A-Za-z_][\w]*))?/gi;
  let m;
  while ((m = re.exec(text))) {
    const columns = byName.get(m[1].toLowerCase());
    if (!columns) continue;
    let alias = m[2] && !RESERVED_AFTER_TABLE.has(m[2].toLowerCase()) ? m[2] : null;
    found.push({ name: m[1], short: m[1].split(".").pop(), alias, columns });
  }
  return found;
}

function columnCompletions(datasets) {
  const byName = new Map();
  for (const d of datasets) {
    const cols = d.columns.map((c) => ({ label: c.name, type: "property", detail: c.type, boost: 2 }));
    byName.set(d.name.toLowerCase(), cols);
  }
  return (context) => {
    const text = context.state.doc.toString();
    const tables = tablesInStatement(text, byName);
    if (!tables.length) return null;

    const dotted = context.matchBefore(/[A-Za-z_][\w]*\.[\w]*/);
    if (dotted) {
      const [qualifier] = dotted.text.split(".");
      const q = qualifier.toLowerCase();
      const table = tables.find(
        (t) => (t.alias && t.alias.toLowerCase() === q) || (!t.alias && t.short.toLowerCase() === q)
      );
      if (!table) return null;
      return { from: dotted.from + qualifier.length + 1, options: table.columns, validFor: /^\w*$/ };
    }

    const word = context.matchBefore(/[A-Za-z_][\w]*/);
    if (!word || (word.from === word.to && !context.explicit)) return null;
    if (context.state.sliceDoc(word.from - 1, word.from) === ".") return null;
    const seen = new Set();
    const options = [];
    for (const t of tables)
      for (const c of t.columns)
        if (!seen.has(c.label)) seen.add(c.label), options.push({ ...c, detail: c.detail + " · " + (t.alias || t.short) });
    return { from: word.from, options, validFor: /^\w*$/ };
  };
}

export function create(parent, { doc, onRun, onChange }) {
  const language = new Compartment();
  const extras = new Compartment();
  const runKeys = Prec.highest(
    keymap.of([
      { key: "Mod-Enter", run: () => (onRun(), true) },
      { key: "Shift-Enter", run: () => (onRun(), true) },
    ])
  );
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        runKeys,
        basicSetup,
        keymap.of([indentWithTab]),
        language.of(sql({ dialect: OpteryxSQL, upperCaseKeywords: true })),
        extras.of([]),
        syntaxHighlighting(highlight),
        theme,
        placeholder("SELECT … — Ctrl/⌘ + Enter to run"),
        EditorView.updateListener.of((u) => u.docChanged && onChange && onChange(u.state.doc.toString())),
      ],
    }),
  });

  return {
    view,
    getValue: () => view.state.doc.toString(),
    // The selection if there is one, otherwise the whole document.
    getRunnable() {
      const sel = view.state.selection.main;
      const text = view.state.doc.toString();
      return sel.empty ? { sql: text, offset: 0 } : { sql: text.slice(sel.from, sel.to), offset: sel.from };
    },
    setValue(text) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    },
    insert(text) {
      const { from, to } = view.state.selection.main;
      view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
      view.focus();
    },
    select(from, to) {
      const len = view.state.doc.length;
      from = Math.max(0, Math.min(from, len));
      to = Math.max(from, Math.min(to, len));
      view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
      view.focus();
    },
    lineColToOffset(line, col) {
      const doc = view.state.doc;
      if (line < 1 || line > doc.lines) return null;
      const l = doc.line(line);
      return Math.min(l.from + Math.max(0, col - 1), l.to);
    },
    setCatalog(datasets, functions) {
      const schema = schemaFrom(datasets);
      view.dispatch({
        effects: [
          language.reconfigure(sql({ dialect: OpteryxSQL, upperCaseKeywords: true, schema })),
          extras.reconfigure([
            OpteryxSQL.language.data.of({ autocomplete: functionCompletions(functions) }),
            OpteryxSQL.language.data.of({ autocomplete: columnCompletions(datasets) }),
          ]),
        ],
      });
    },
    focus: () => view.focus(),
  };
}
