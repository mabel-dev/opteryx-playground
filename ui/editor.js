// Entry point for static/vendor/editor.js. Exposes window.PlaygroundEditor.
import { EditorView, keymap, placeholder, Decoration, ViewPlugin, MatchDecorator } from "@codemirror/view";
import { EditorState, Compartment, Prec, StateEffect, StateField } from "@codemirror/state";
import { basicSetup } from "codemirror";
import { sql, SQLDialect, StandardSQL } from "@codemirror/lang-sql";
import { indentWithTab } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { format as formatSQL } from "sql-formatter";
import { tags as t } from "@lezer/highlight";

// Opteryx's reserved words. lang-sql's StandardSQL spec carries no keyword list of
// its own to extend, and PostgreSQL's marks ordinary names (name, upper) as keywords.
const KEYWORDS =
  "select from where and or not as on join inner left right full outer cross natural semi anti using " +
  "group by order having limit offset fetch first next rows row only distinct all any some union intersect except " +
  "case when then else end in is null true false like ilike rlike similar to between exists " +
  "with recursive values explain analyze describe desc asc show columns functions extended set " +
  "over partition window filter within unnest cast try_cast interval for dates during at time zone " +
  "nulls last escape lateral qualify current_date current_time current_timestamp";
const TYPES =
  "array struct varchar char text int int64 integer bigint smallint float float64 double decimal numeric " +
  "bool boolean blob date time timestamp";

const OpteryxSQL = SQLDialect.define({
  ...StandardSQL.spec,
  keywords: KEYWORDS,
  types: TYPES,
  identifierQuotes: '"`',
  specialVar: "@$",
});

const highlight = HighlightStyle.define([
  { tag: t.keyword, color: "#1F2E61", fontWeight: "700" },
  { tag: [t.string, t.special(t.string)], color: "#8A5300" },
  { tag: [t.number, t.bool, t.null], color: "#A04A12" },
  { tag: t.comment, color: "#5F6B78", fontStyle: "italic" },
  { tag: [t.operator, t.punctuation], color: "#3D4A4E" },
  { tag: [t.typeName, t.standard(t.name)], color: "#1F2E61", fontWeight: "700" },
  { tag: [t.special(t.name), t.variableName, t.name], color: "#3D4A4E" },
]);

// lang-sql gives a function call no tag of its own, so names followed by "(" are
// marked here, outside strings and comments.
const functionMark = Decoration.mark({ class: "cm-fn" });
const functionMatcher = new MatchDecorator({
  regexp: /\b[A-Za-z_][A-Za-z0-9_]*(?=\s*\()/g,
  decorate(add, from, to, match, view) {
    const node = syntaxTree(view.state).resolveInner(from, 1);
    if (/String|Comment|QuotedIdentifier/.test(node.name)) return;
    if (/^(IN|AS|ON|AND|OR|NOT|EXISTS|FROM|JOIN|VALUES|USING|OVER|WITH|SELECT|WHERE)$/i.test(match[0])) return;
    add(from, to, functionMark);
  },
});
const functionHighlight = ViewPlugin.fromClass(
  class {
    constructor(view) { this.decorations = functionMatcher.createDeco(view); }
    update(u) { this.decorations = functionMatcher.updateDeco(u, this.decorations); }
  },
  { decorations: (v) => v.decorations }
);

// The engine's error position, underlined until the text changes.
const setError = StateEffect.define();
const errorMark = Decoration.mark({ class: "cm-error-mark" });
const errorField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) if (e.is(setError)) return e.value ? Decoration.set([errorMark.range(e.value.from, e.value.to)]) : Decoration.none;
    return tr.docChanged ? Decoration.none : deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "14px", backgroundColor: "#fff", color: "#3D4A4E" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "26px" },
  ".cm-content": { caretColor: "#1F2E61", padding: "8px 0" },
  ".cm-gutters": { backgroundColor: "#fff", color: "#94A3B8", border: "none", paddingLeft: "6px" },
  ".cm-activeLine": { backgroundColor: "#F8FAFC" },
  ".cm-activeLineGutter": { backgroundColor: "#F8FAFC", color: "#5F6B78" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "rgba(7,121,124,.16) !important",
  },
  ".cm-cursor": { borderLeftColor: "#1F2E61", borderLeftWidth: "2px" },
  ".cm-fn, .cm-fn span": { color: "#07797C !important" },
  ".cm-foldGutter": { display: "none !important" },
  ".cm-placeholder": { color: "#5F6B78" },
  ".cm-tooltip": { backgroundColor: "#fff", border: "1px solid #D9E2E8", borderRadius: "8px", color: "#1F2E61", overflow: "hidden" },
  ".cm-tooltip-autocomplete > ul": { fontFamily: "var(--font-mono)", fontSize: "13px" },
  ".cm-tooltip-autocomplete > ul > li": { padding: "2px 8px !important" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "#1F2E61", color: "#fff" },
  ".cm-completionDetail": { color: "#5F6B78", fontStyle: "normal", marginLeft: "8px" },
  "li[aria-selected] .cm-completionDetail": { color: "#C9D2E0" },
  ".cm-completionInfo": { maxWidth: "360px", fontFamily: "var(--font-body)", fontSize: "12px" },
  ".cm-error-mark": { textDecoration: "underline wavy #D50000", textUnderlineOffset: "4px", textDecorationSkipInk: "none" },
  ".cm-panels": { backgroundColor: "#F8FAFC", color: "#1F2E61", borderColor: "#D9E2E8" },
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

export function create(parent, { doc, onRun, onChange, onEscape }) {
  const language = new Compartment();
  const extras = new Compartment();
  const runKeys = Prec.highest(
    keymap.of([
      { key: "Mod-Enter", run: () => (onRun(), true) },
      { key: "Shift-Enter", run: () => (onRun(), true) },
      { key: "Escape", run: () => !!(onEscape && onEscape()) },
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
        functionHighlight,
        errorField,
        theme,
        placeholder("Write a query, then press Run"),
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
    // Underline the engine's error position; null clears it.
    markError(from, to) {
      const len = view.state.doc.length;
      if (from === null || from === undefined) return view.dispatch({ effects: setError.of(null) });
      from = Math.max(0, Math.min(from, len));
      to = Math.max(from, Math.min(to, len));
      if (to === from) to = Math.min(len, from + 1);
      view.dispatch({ effects: setError.of(to > from ? { from, to } : null) });
    },
    // Reformat the whole document. Returns false if the formatter could not parse it.
    format() {
      const text = view.state.doc.toString();
      let out;
      try {
        out = formatSQL(text, { language: "mysql", keywordCase: "upper", tabWidth: 2, paramTypes: { custom: [] } });
      } catch (e) {
        return false;
      }
      if (out !== text) view.dispatch({ changes: { from: 0, to: text.length, insert: out } });
      view.focus();
      return true;
    },
    focus: () => view.focus(),
  };
}
