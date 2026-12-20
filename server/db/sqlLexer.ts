/**
 * Single-pass SQL lexical scanner for security validation across PostgreSQL and SQLite.
 *
 * Unlike fragile regex comment/string stripping (which can be bypassed by placing `--` or `/*`
 * inside string literals, dollar-quoted strings, or quoted identifiers), this lexer tracks
 * exact SQL lexical state in one left-to-right pass and fails closed on unterminated constructs
 * or Unicode-escaped identifiers (`U&"..."`).
 */

export type SqlTokenType = 'word' | 'quoted_ident' | 'string' | 'dollar_string' | 'number' | 'symbol';

export interface SqlToken {
  type: SqlTokenType;
  /** Unescaped text for words/quoted_ident/symbols, tag name for dollar_string, or normalized literal placeholder. */
  value: string;
  upper: string;
  lower: string;
  position: number;
  /** Decoded raw content of single-quoted ('...'), escape (E'...'), or dollar-quoted ($tag$...$tag$) string literals. */
  literalText?: string;
}

export type SqlLexResult =
  | { ok: true; tokens: SqlToken[] }
  | { ok: false; error: string };

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9') || ch === '$';
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

function isDollarTagStart(ch: string): boolean {
  return isIdentStart(ch) || ch.charCodeAt(0) >= 0x80;
}

function isDollarTagPart(ch: string): boolean {
  return isDollarTagStart(ch) || isDigit(ch);
}

/**
 * Matches a PostgreSQL dollar-quote delimiter at position `pos` (`$$` or `$tag$` where tag starts
 * with `[A-Za-z_\x80-\xff]` per PostgreSQL `scan.l`, never positional parameters like `$1`).
 */
function matchDollarTag(sql: string, pos: number): string | null {
  if (sql[pos] !== '$') return null;
  let j = pos + 1;
  if (j < sql.length && sql[j] === '$') {
    return '$$';
  }
  if (j >= sql.length || !isDollarTagStart(sql[j])) {
    return null;
  }
  j += 1;
  while (j < sql.length && isDollarTagPart(sql[j])) {
    j += 1;
  }
  if (j < sql.length && sql[j] === '$') {
    return sql.slice(pos, j + 1);
  }
  return null;
}

export interface SqlLexerOptions {
  /**
   * SQL dialect controlling bracket (`[...]`) and backtick (`` `...` ``) handling:
   * - `'sqlite'` (default): treats `[...]` and `` `...` `` as SQLite quoted identifiers.
   * - `'postgres'`: treats `[`, `]`, and `` ` `` as symbol tokens so PostgreSQL array
   *   constructors/subscripts and operators cannot desync lexical validation.
   */
  dialect?: 'sqlite' | 'postgres';
}

export function tokenizeSqlForValidation(rawSql: string, options?: SqlLexerOptions): SqlLexResult {
  const dialect = options?.dialect ?? 'sqlite';
  const sql = String(rawSql ?? '');
  if (sql.includes('\0')) {
    return { ok: false, error: 'Null byte (\\0) dalam query SQL ditolak demi keamanan.' };
  }

  const tokens: SqlToken[] = [];
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];

    // 1. Whitespace
    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    // 2. Line comment (-- ... \n or \r per PostgreSQL scan.l non_newline [^\n\r])
    if (ch === '-' && i + 1 < len && sql[i + 1] === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n' && sql[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    // 3. Nested block comment (/* ... /* ... */ ... */) per PostgreSQL specification
    if (ch === '/' && i + 1 < len && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === '/' && i + 1 < len && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && i + 1 < len && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth > 0) {
        return { ok: false, error: 'Komentar blok SQL tidak ditutup (unterminated /* comment).' };
      }
      continue;
    }

    // 4. Reject Unicode-escaped identifiers/strings (U&"..." / U&'...') fail-closed to prevent identifier obfuscation
    if ((ch === 'u' || ch === 'U') && i + 2 < len && sql[i + 1] === '&' && (sql[i + 2] === '"' || sql[i + 2] === "'")) {
      return {
        ok: false,
        error: 'Identifier atau literal SQL dengan escape Unicode (U&) tidak diizinkan demi isolasi tenant.',
      };
    }

    // 5. PostgreSQL C-style escape string literal (E'...' / e'...') supporting \' and \\ as well as ''
    if ((ch === 'e' || ch === 'E') && i + 1 < len && sql[i + 1] === "'") {
      const start = i;
      i += 2;
      let closed = false;
      let decoded = '';
      while (i < len) {
        if (sql[i] === '\\' && i + 1 < len) {
          const esc = sql[i + 1];
          if (esc === 'n') {
            decoded += '\n';
            i += 2;
          } else if (esc === 'r') {
            decoded += '\r';
            i += 2;
          } else if (esc === 't') {
            decoded += '\t';
            i += 2;
          } else if (esc === 'b') {
            decoded += '\b';
            i += 2;
          } else if (esc === 'f') {
            decoded += '\f';
            i += 2;
          } else if (esc === 'x') {
            const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(sql.slice(i + 2, i + 4));
            if (hexMatch) {
              decoded += String.fromCharCode(parseInt(hexMatch[0], 16));
              i += 2 + hexMatch[0].length;
            } else {
              decoded += esc;
              i += 2;
            }
          } else if (esc === 'u' && /^[0-9a-fA-F]{4}/.test(sql.slice(i + 2, i + 6))) {
            decoded += String.fromCharCode(parseInt(sql.slice(i + 2, i + 6), 16));
            i += 6;
          } else if (esc === 'U' && /^[0-9a-fA-F]{8}/.test(sql.slice(i + 2, i + 10))) {
            const cp = parseInt(sql.slice(i + 2, i + 10), 16);
            decoded += cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
            i += 10;
          } else if (esc >= '0' && esc <= '7') {
            const octMatch = /^[0-7]{1,3}/.exec(sql.slice(i + 1, i + 4));
            if (octMatch) {
              decoded += String.fromCharCode(parseInt(octMatch[0], 8));
              i += 1 + octMatch[0].length;
            } else {
              decoded += esc;
              i += 2;
            }
          } else {
            decoded += esc;
            i += 2;
          }
          continue;
        }
        if (sql[i] === "'") {
          if (i + 1 < len && sql[i + 1] === "'") {
            decoded += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        decoded += sql[i];
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: "String literal escape SQL (E'...') tidak ditutup." };
      }
      tokens.push({ type: 'string', value: "''", upper: "''", lower: "''", position: start, literalText: decoded });
      continue;
    }

    // 6. Standard single-quoted string literal ('...' with '' escapes)
    if (ch === "'") {
      const start = i;
      i += 1;
      let closed = false;
      let decoded = '';
      while (i < len) {
        if (sql[i] === "'") {
          if (i + 1 < len && sql[i + 1] === "'") {
            decoded += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        decoded += sql[i];
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: 'String literal SQL tidak ditutup.' };
      }
      tokens.push({ type: 'string', value: "''", upper: "''", lower: "''", position: start, literalText: decoded });
      continue;
    }

    // 7. Double-quoted identifier ("..." with "" escapes)
    if (ch === '"') {
      const start = i;
      i += 1;
      let value = '';
      let closed = false;
      while (i < len) {
        if (sql[i] === '"') {
          if (i + 1 < len && sql[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        value += sql[i];
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: 'Quoted identifier SQL tidak ditutup.' };
      }
      tokens.push({
        type: 'quoted_ident',
        value,
        upper: value.toUpperCase(),
        lower: value.toLowerCase(),
        position: start,
      });
      continue;
    }

    // 8. Backtick quoted identifiers (SQLite compatibility only — disabled in PostgreSQL)
    if (ch === '`' && dialect !== 'postgres') {
      const start = i;
      i += 1;
      let value = '';
      let closed = false;
      while (i < len) {
        if (sql[i] === '`') {
          if (i + 1 < len && sql[i + 1] === '`') {
            value += '`';
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        value += sql[i];
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: 'Backtick identifier SQL tidak ditutup.' };
      }
      tokens.push({
        type: 'quoted_ident',
        value,
        upper: value.toUpperCase(),
        lower: value.toLowerCase(),
        position: start,
      });
      continue;
    }

    // 8b. SQLite bracket-quoted identifier ([...]) — disabled in PostgreSQL mode
    // where `[` and `]` are array literal/subscript operators (`ARRAY[(SELECT ...)]`).
    if (ch === '[' && dialect !== 'postgres') {
      const start = i;
      i += 1;
      let value = '';
      let closed = false;
      while (i < len) {
        if (sql[i] === ']') {
          i += 1;
          closed = true;
          break;
        }
        value += sql[i];
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: 'Bracket identifier SQL ([...]) tidak ditutup.' };
      }
      tokens.push({
        type: 'quoted_ident',
        value,
        upper: value.toUpperCase(),
        lower: value.toLowerCase(),
        position: start,
      });
      continue;
    }

    // 9. Dollar-quoted string ($tag$...$tag$)
    if (ch === '$') {
      const tag = matchDollarTag(sql, i);
      if (tag) {
        const start = i;
        const closeIdx = sql.indexOf(tag, i + tag.length);
        if (closeIdx === -1) {
          return { ok: false, error: `Dollar-quoted SQL literal (${tag}) tidak ditutup.` };
        }
        const literalText = sql.slice(i + tag.length, closeIdx);
        i = closeIdx + tag.length;
        tokens.push({
          type: 'dollar_string',
          value: tag,
          upper: tag.toUpperCase(),
          lower: tag.toLowerCase(),
          position: start,
          literalText,
        });
        continue;
      }
      // Positional parameter ($1, $2, ...)
      if (i + 1 < len && isDigit(sql[i + 1])) {
        const start = i;
        i += 1;
        while (i < len && isDigit(sql[i])) i += 1;
        const val = sql.slice(start, i);
        tokens.push({ type: 'symbol', value: val, upper: val, lower: val, position: start });
        continue;
      }
    }

    // 10. Unquoted identifier or keyword
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(sql[i])) {
        i += 1;
      }
      const val = sql.slice(start, i);
      tokens.push({
        type: 'word',
        value: val,
        upper: val.toUpperCase(),
        lower: val.toLowerCase(),
        position: start,
      });
      continue;
    }

    // 11. Numeric literal
    if (isDigit(ch)) {
      const start = i;
      i += 1;
      while (i < len && (isDigit(sql[i]) || sql[i] === '.')) {
        i += 1;
      }
      const val = sql.slice(start, i);
      tokens.push({ type: 'number', value: val, upper: val, lower: val, position: start });
      continue;
    }

    // 12. Single-character symbol/punctuation
    tokens.push({ type: 'symbol', value: ch, upper: ch, lower: ch, position: i });
    i += 1;
  }

  return { ok: true, tokens };
}
