export function splitSql(sql) {
  const out = [];
  let start = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    const n = sql[i + 1];

    if (lineComment) {
      if (c === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (c === "*" && n === "/") { blockComment = false; i++; }
      continue;
    }
    if (quote) {
      if (c === quote) {
        if (n === quote) { i++; continue; }
        quote = null;
      } else if (c === "\\" && quote === "'") i++;
      continue;
    }
    if (c === "-" && n === "-") { lineComment = true; i++; continue; }
    if (c === "/" && n === "*") { blockComment = true; i++; continue; }
    if (c === "'" || c === '"' || c === "`") { quote = c; continue; }

    if (c === ";") {
      const part = sql.slice(start, i).trim();
      const withoutComments = part.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
      const isTrigger = /^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(withoutComments);
      // Trigger bodies contain their own statement terminators. Keep them
      // together until the outer BEGIN...END statement has closed.
      if (isTrigger && !/\bEND\s*$/i.test(part)) continue;
      if (part) out.push(part);
      start = i + 1;
    }
  }

  if (quote || blockComment) throw new Error("SQL içinde kapanmamış tırnak veya yorum var.");
  const last = sql.slice(start).trim();
  if (last) out.push(last);
  return out;
}
