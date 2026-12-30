import type { ScannedFile } from "@vetdock/core";

/**
 * Line-based injection sinks for Python web code (VD-APP-005). Each check needs
 * both a dangerous sink and a string that is visibly built at runtime, so
 * parameterized queries and constant templates stay quiet.
 */

export interface PythonSinkHit {
  readonly line: number;
  readonly why: string;
  readonly remediation: string;
  readonly severity?: "critical" | "high" | "medium";
}

const SQL_SHAPE_RE = /\b(?:SELECT\s[\s\S]*?\bFROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|DROP\s+TABLE|WHERE)\b/i;
/** A string built at runtime: f-string with a placeholder, `%` formatting, `.format(`, or concatenation. */
const FORMATTED_RE = /\bf(["'])(?:(?!\1).)*\{[^}]+\}|["']\s*%\s*[\w(]|["']\s*\.format\(|["']\s*\+\s*\w|\w\s*\+\s*["']/;
const REQUEST_RE = /\brequest\.(?:args|form|json|values|data|get_json|query_params|path_params|url|cookies|headers|files)\b|\brequest\.(?:GET|POST)\b/;

function stripComment(line: string): string {
  const idx = line.indexOf("#");
  if (idx === -1) return line;
  const before = line.slice(0, idx);
  const quotes = (before.match(/["']/g) ?? []).length;
  return quotes % 2 === 0 ? before : line;
}

/** Joins a statement that continues over following lines (open brackets or triple quotes). */
function statementAt(lines: readonly string[], i: number): string {
  let text = lines[i] ?? "";
  let depth = 0;
  const count = (s: string) => {
    for (const ch of s) depth += ch === "(" || ch === "[" || ch === "{" ? 1 : ch === ")" || ch === "]" || ch === "}" ? -1 : 0;
  };
  count(text);
  let triple = (text.match(/'''|"""/g) ?? []).length % 2 === 1;
  let j = i + 1;
  while ((depth > 0 || triple) && j < lines.length && j - i < 30) {
    const next = lines[j] ?? "";
    text += `\n${next}`;
    count(next);
    if ((next.match(/'''|"""/g) ?? []).length % 2 === 1) triple = !triple;
    j += 1;
  }
  return text;
}

export function analyzePythonInjection(file: ScannedFile): PythonSinkHit[] {
  const content = file.content;
  if (!/\b(?:execute|executemany|render_template_string|yaml\.load|pickle\.loads?|eval|exec|Template)\s*\(/.test(content)) return [];
  const lines = file.lines;
  const hits: PythonSinkHit[] = [];
  const sqlVars = new Set<string>();
  const requestTemplateVars = new Set<string>();

  for (let i = 0; i < lines.length; i += 1) {
    const raw = stripComment(lines[i] ?? "");
    if (!raw.trim()) continue;

    // Track `query = "SELECT ... '%s'" % term` and `tpl = '''<h1>%s</h1>''' % request.url`.
    const assign = /^\s*([A-Za-z_]\w*)\s*=\s*(.+)$/.exec(raw);
    if (assign?.[1] && !/^\s*[=!<>]/.test(assign[2] ?? "")) {
      const stmt = statementAt(lines, i);
      const rhs = stmt.slice(stmt.indexOf("=") + 1);
      if (FORMATTED_RE.test(rhs) && SQL_SHAPE_RE.test(rhs)) sqlVars.add(assign[1]);
      if (FORMATTED_RE.test(rhs) && REQUEST_RE.test(rhs) && /<\w|\{\{|\{%/.test(rhs)) requestTemplateVars.add(assign[1]);
      if (REQUEST_RE.test(rhs) && /(?:%|\.format\(|\+|\bf["'])/.test(rhs) && /<\w/.test(rhs)) requestTemplateVars.add(assign[1]);
    }

    // 1. SQL built from strings, passed to execute().
    const exec = /\.(?:execute|executemany|exec_driver_sql)\(\s*(.*)$/.exec(raw);
    if (exec) {
      const stmt = statementAt(lines, i);
      const argText = stmt.slice(stmt.search(/\.(?:execute|executemany|exec_driver_sql)\(/));
      const firstArg = /\(\s*([A-Za-z_]\w*)\s*[,)]/.exec(argText)?.[1];
      const inline = FORMATTED_RE.test(argText.split(/,\s*(?:\(|\[|\{|params|parameters)/)[0] ?? "") && SQL_SHAPE_RE.test(argText);
      if (inline || (firstArg && sqlVars.has(firstArg))) {
        hits.push({
          line: i + 1,
          why: "SQL text is built with f-strings, % formatting, .format() or concatenation and passed to execute(), so user input can change the query (SQL injection).",
          remediation:
            'Pass values separately: cursor.execute("SELECT ... WHERE username = %s", (username,)) or use SQLAlchemy text() with bound parameters.',
        });
        continue;
      }
    }

    // 2. Server-side template injection.
    const tpl = /\brender_template_string\(\s*([^,)]+)/.exec(raw);
    if (tpl) {
      const arg = (tpl[1] ?? "").trim();
      if (requestTemplateVars.has(arg) || (REQUEST_RE.test(arg) && FORMATTED_RE.test(statementAt(lines, i))) || REQUEST_RE.test(arg)) {
        hits.push({
          line: i + 1,
          severity: "critical",
          why: "Request data is placed inside a template string that Jinja then renders. Attackers can send {{ ... }} expressions and run code on the server (SSTI).",
          remediation: "Use render_template() with a template file and pass request data as a variable; never format it into the template source.",
        });
        continue;
      }
    }

    // 3. Unsafe YAML / pickle deserialization.
    const yaml = /\byaml\.load\((.*)$/.exec(raw);
    if (yaml) {
      const stmt = statementAt(lines, i);
      // Only the default/unsafe loaders build arbitrary objects; an explicit custom Loader is usually a SafeLoader subclass.
      const loader = /Loader\s*=\s*([\w.]+)/.exec(stmt)?.[1];
      if (!loader || /^(?:yaml\.)?(?:Unsafe|Full)?Loader$/.test(loader)) {
        hits.push({
          line: i + 1,
          why: "yaml.load() without SafeLoader can build arbitrary Python objects from the document, which lets a crafted file run code.",
          remediation: "Use yaml.safe_load(...) or yaml.load(data, Loader=yaml.SafeLoader).",
        });
        continue;
      }
    }
    if (/\bpickle\.loads?\(/.test(raw) && (REQUEST_RE.test(raw) || /\b(?:request|upload|data|payload|body)\b/i.test(raw))) {
      hits.push({
        line: i + 1,
        why: "pickle.load()/loads() on data that may come from a request runs arbitrary code during unpickling.",
        remediation: "Accept JSON (or another data-only format) from clients; never unpickle untrusted input.",
      });
      continue;
    }

    // 4. eval / exec of request data.
    if (/(?<![\w.])(?:eval|exec)\(/.test(raw) && REQUEST_RE.test(raw)) {
      hits.push({
        line: i + 1,
        severity: "critical",
        why: "Request data is passed to eval()/exec(), so anyone can run Python code on the server.",
        remediation: "Parse the input explicitly (int(), float(), json.loads()) or use ast.literal_eval for literals.",
      });
    }
  }
  return hits;
}
