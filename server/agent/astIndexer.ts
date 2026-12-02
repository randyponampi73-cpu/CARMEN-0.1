import path from 'node:path';
import ts from 'typescript';
import { sha256 } from '../security';

export type AstSymbolKind =
  | 'function'
  | 'class'
  | 'method'
  | 'interface'
  | 'type'
  | 'enum'
  | 'variable';

export type AstParserStatus =
  | 'parsed'
  | 'parsed_with_errors'
  | 'non_ast'
  | 'skipped_oversized'
  | 'parse_failed';

export interface AstSourceLocation {
  line: number;
  column: number;
  endLine: number;
}

export interface AstSymbolRecord {
  sourceFile: string;
  name: string;
  kind: AstSymbolKind;
  exported: boolean;
  isDefaultExport: boolean;
  parentSymbol?: string;
  location: AstSourceLocation;
  parserStatus: AstParserStatus;
  contentHash: string;
  indexedAt: string;
}

export interface AstImportBinding {
  imported: string;
  local: string;
  isTypeOnly: boolean;
}

export interface AstImportRecord {
  sourceFile: string;
  specifier: string;
  kind: 'import' | 'reexport' | 'require' | 'dynamic_import';
  bindings: AstImportBinding[];
  defaultImport?: string;
  namespaceImport?: string;
  isStarExport?: boolean;
  isTypeOnly: boolean;
  line: number;
}

export interface AstCallSite {
  sourceFile: string;
  callerSymbol: string;
  calleeName: string;
  qualifier?: string;
  isNewExpression?: boolean;
  line: number;
}

export interface AstTypeReference {
  sourceFile: string;
  ownerSymbol: string;
  ownerKind: AstSymbolKind;
  referencedType: string;
  relationship: 'extends' | 'implements' | 'type_ref';
  line: number;
}

export interface AstApiRouteEvidence {
  method: string;
  path: string;
  line: number;
}

export interface AstFrontendApiCallEvidence {
  method: string;
  path: string;
  line: number;
}

export interface AstSyntaxDiagnostic {
  line: number;
  column: number;
  message: string;
}

export interface AstFileAnalysis {
  sourceFile: string;
  language: string;
  contentHash: string;
  indexedAt: string;
  lineCount: number;
  parserStatus: AstParserStatus;
  symbols: AstSymbolRecord[];
  exports: string[];
  imports: AstImportRecord[];
  callSites: AstCallSite[];
  typeReferences: AstTypeReference[];
  apiRoutes: AstApiRouteEvidence[];
  frontendApiCalls: AstFrontendApiCallEvidence[];
  syntaxErrors: AstSyntaxDiagnostic[];
  localDeclarations: string[];
}

export const DEFAULT_MAX_AST_FILE_BYTES = 512 * 1024;
const MAX_CALL_SITES_PER_FILE = 300;
const MAX_TYPE_REFS_PER_FILE = 250;
const MAX_SYNTAX_DIAGNOSTICS = 20;

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all']);
const BUILTIN_TYPE_NAMES = new Set([
  'Array', 'ReadonlyArray', 'Promise', 'Record', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit',
  'Exclude', 'Extract', 'NonNullable', 'ReturnType', 'Parameters', 'InstanceType', 'Awaited',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'RegExp', 'Error', 'URL', 'URLSearchParams',
  'Uint8Array', 'Buffer', 'Response', 'Request', 'Headers', 'AbortSignal', 'Function', 'Object',
  'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'PromiseLike', 'Iterable', 'AsyncIterable',
]);

export function detectAstScriptKind(filePath: string): { supported: boolean; language: string; scriptKind?: ts.ScriptKind } {
  const ext = path.posix.extname(filePath).toLowerCase();
  switch (ext) {
    case '.ts':
    case '.mts':
    case '.cts':
      return { supported: true, language: 'typescript', scriptKind: ts.ScriptKind.TS };
    case '.tsx':
      return { supported: true, language: 'typescript', scriptKind: ts.ScriptKind.TSX };
    case '.js':
    case '.mjs':
    case '.cjs':
      return { supported: true, language: 'javascript', scriptKind: ts.ScriptKind.JS };
    case '.jsx':
      return { supported: true, language: 'javascript', scriptKind: ts.ScriptKind.JSX };
    case '.sql':
      return { supported: false, language: 'sql' };
    case '.json':
      return { supported: false, language: 'json' };
    case '.html':
    case '.htm':
      return { supported: false, language: 'html' };
    case '.css':
    case '.scss':
      return { supported: false, language: 'css' };
    case '.md':
      return { supported: false, language: 'markdown' };
    case '.yaml':
    case '.yml':
      return { supported: false, language: 'yaml' };
    default:
      return { supported: false, language: ext.slice(1) || 'text' };
  }
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods && mods.some((m) => m.kind === kind));
}

function getLocation(sourceFile: ts.SourceFile, node: ts.Node): AstSourceLocation {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  return {
    line: start.line + 1,
    column: start.character + 1,
    endLine: end.line + 1,
  };
}

function extractStringLiteralText(expr: ts.Expression | undefined): string | null {
  if (!expr) return null;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  if (ts.isTemplateExpression(expr)) {
    // Capture static prefix for API paths like `/api/orders/${id}`
    const prefix = expr.head.text;
    if (prefix.startsWith('/api') || prefix.startsWith('./api')) {
      return `${prefix}:param`;
    }
  }
  return null;
}

function collectTypeReferenceNames(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  ownerSymbol: string,
  ownerKind: AstSymbolKind,
  out: AstTypeReference[]
): void {
  const visit = (cur: ts.Node): void => {
    if (out.length >= MAX_TYPE_REFS_PER_FILE) return;
    if (ts.isTypeReferenceNode(cur)) {
      const name = ts.isIdentifier(cur.typeName)
        ? cur.typeName.text
        : cur.typeName.getText(sourceFile);
      const baseName = name.split('.')[0];
      if (baseName && !BUILTIN_TYPE_NAMES.has(baseName)) {
        const loc = getLocation(sourceFile, cur);
        out.push({
          sourceFile: sourceFile.fileName,
          ownerSymbol,
          ownerKind,
          referencedType: name,
          relationship: 'type_ref',
          line: loc.line,
        });
      }
    }
    ts.forEachChild(cur, visit);
  };
  visit(node);
}

function extractParseDiagnostics(sourceFile: ts.SourceFile): AstSyntaxDiagnostic[] {
  const internal = sourceFile as ts.SourceFile & { parseDiagnostics?: ts.DiagnosticWithLocation[] };
  const raw = Array.isArray(internal.parseDiagnostics) ? internal.parseDiagnostics : [];
  return raw.slice(0, MAX_SYNTAX_DIAGNOSTICS).map((d) => {
    const pos = typeof d.start === 'number' ? sourceFile.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
    return {
      line: pos.line + 1,
      column: pos.character + 1,
      message: ts.flattenDiagnosticMessageText(d.messageText, ' ').slice(0, 220),
    };
  });
}

/**
 * Pure static AST parser backed by the TypeScript Compiler API (`ts.createSourceFile`).
 * Never executes source code, never reads the filesystem, and gracefully recovers from syntax errors.
 */
export function parseFileAst(
  filePath: string,
  content: string,
  options: { hash?: string; maxFileBytes?: number; indexedAt?: string } = {}
): AstFileAnalysis {
  const text = String(content || '');
  const contentHash = options.hash || sha256(text);
  const indexedAt = options.indexedAt || new Date().toISOString();
  const lineCount = text ? text.split('\n').length : 0;
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_AST_FILE_BYTES;
  const { supported, language, scriptKind } = detectAstScriptKind(filePath);

  const baseEmpty = (parserStatus: AstParserStatus): AstFileAnalysis => ({
    sourceFile: filePath,
    language,
    contentHash,
    indexedAt,
    lineCount,
    parserStatus,
    symbols: [],
    exports: [],
    imports: [],
    callSites: [],
    typeReferences: [],
    apiRoutes: [],
    frontendApiCalls: [],
    syntaxErrors: [],
    localDeclarations: [],
  });

  if (!supported || scriptKind === undefined) {
    return baseEmpty('non_ast');
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return baseEmpty('skipped_oversized');
  }

  let sourceFile: ts.SourceFile;
  try {
    sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKind);
  } catch (err) {
    const failed = baseEmpty('parse_failed');
    failed.syntaxErrors.push({
      line: 1,
      column: 1,
      message: err instanceof Error ? err.message.slice(0, 220) : 'AST parse exception',
    });
    return failed;
  }

  const syntaxErrors = extractParseDiagnostics(sourceFile);
  const parserStatus: AstParserStatus = syntaxErrors.length > 0 ? 'parsed_with_errors' : 'parsed';

  const symbols: AstSymbolRecord[] = [];
  const exportedNames = new Set<string>();
  const localDecls = new Set<string>();
  const imports: AstImportRecord[] = [];
  const callSites: AstCallSite[] = [];
  const typeReferences: AstTypeReference[] = [];
  const apiRoutes: AstApiRouteEvidence[] = [];
  const frontendApiCalls: AstFrontendApiCallEvidence[] = [];

  const addSymbol = (
    name: string,
    kind: AstSymbolKind,
    node: ts.Node,
    exported: boolean,
    isDefaultExport: boolean,
    parentSymbol?: string
  ) => {
    if (!name) return;
    if (!parentSymbol) localDecls.add(name);
    if (exported) exportedNames.add(name);
    symbols.push({
      sourceFile: filePath,
      name,
      kind,
      exported,
      isDefaultExport,
      ...(parentSymbol ? { parentSymbol } : {}),
      location: getLocation(sourceFile, node),
      parserStatus,
      contentHash,
      indexedAt,
    });
  };

  // Track active enclosing callable/class scope for accurate caller provenance
  const scopeStack: string[] = ['<module>'];
  const currentCaller = () => scopeStack[scopeStack.length - 1] || '<module>';

  const visit = (node: ts.Node): void => {
    // 1) Imports
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const clause = node.importClause;
      const isTypeOnly = Boolean(clause?.isTypeOnly);
      const bindings: AstImportBinding[] = [];
      let defaultImport: string | undefined;
      let namespaceImport: string | undefined;

      if (clause?.name) {
        defaultImport = clause.name.text;
        bindings.push({ imported: 'default', local: clause.name.text, isTypeOnly });
      }
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          namespaceImport = clause.namedBindings.name.text;
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            bindings.push({
              imported: el.propertyName ? el.propertyName.text : el.name.text,
              local: el.name.text,
              isTypeOnly: isTypeOnly || el.isTypeOnly,
            });
          }
        }
      }
      imports.push({
        sourceFile: filePath,
        specifier,
        kind: 'import',
        bindings,
        ...(defaultImport ? { defaultImport } : {}),
        ...(namespaceImport ? { namespaceImport } : {}),
        isTypeOnly,
        line: getLocation(sourceFile, node).line,
      });
      return;
    }

    // 2) Export declarations (`export { a, b as c }`, `export { x } from './y'`, `export * from './z'`)
    if (ts.isExportDeclaration(node)) {
      const loc = getLocation(sourceFile, node);
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const specifier = node.moduleSpecifier.text;
        const bindings: AstImportBinding[] = [];
        let isStarExport = false;
        let namespaceImport: string | undefined;

        if (!node.exportClause) {
          isStarExport = true;
        } else if (ts.isNamespaceExport(node.exportClause)) {
          namespaceImport = node.exportClause.name.text;
          exportedNames.add(node.exportClause.name.text);
        } else if (ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            const exportedName = el.name.text;
            const origName = el.propertyName ? el.propertyName.text : el.name.text;
            exportedNames.add(exportedName);
            bindings.push({
              imported: origName,
              local: exportedName,
              isTypeOnly: node.isTypeOnly || el.isTypeOnly,
            });
          }
        }

        imports.push({
          sourceFile: filePath,
          specifier,
          kind: 'reexport',
          bindings,
          ...(namespaceImport ? { namespaceImport } : {}),
          ...(isStarExport ? { isStarExport: true } : {}),
          isTypeOnly: node.isTypeOnly,
          line: loc.line,
        });
      } else if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          const exportedName = el.name.text;
          const localName = el.propertyName ? el.propertyName.text : el.name.text;
          exportedNames.add(exportedName);
          // Mark previously parsed local symbol as exported if present
          for (const sym of symbols) {
            if (sym.name === localName && !sym.parentSymbol) {
              sym.exported = true;
            }
          }
        }
      }
      return;
    }

    // 2b) Default export assignments (`export default App;`, `export default () => ...`)
    if (ts.isExportAssignment(node) && !node.isExportEquals) {
      exportedNames.add('default');
      if (ts.isIdentifier(node.expression)) {
        const targetName = node.expression.text;
        for (const sym of symbols) {
          if (sym.name === targetName && !sym.parentSymbol) {
            sym.exported = true;
            sym.isDefaultExport = true;
          }
        }
      }
      return;
    }

    // 3) Function declarations
    if (ts.isFunctionDeclaration(node)) {
      const exported = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      const isDefault = hasModifier(node, ts.SyntaxKind.DefaultKeyword);
      const fnName = node.name?.text || (isDefault ? 'default' : '');
      if (fnName) {
        addSymbol(fnName, 'function', node, exported, isDefault);
      }
      if (node.type && fnName) {
        collectTypeReferenceNames(node.type, sourceFile, fnName, 'function', typeReferences);
      }
      for (const param of node.parameters) {
        if (param.type && fnName) {
          collectTypeReferenceNames(param.type, sourceFile, fnName, 'function', typeReferences);
        }
      }
      scopeStack.push(fnName || '<anonymous>');
      ts.forEachChild(node, visit);
      scopeStack.pop();
      return;
    }

    // 4) Class declarations + extends/implements + methods
    if (ts.isClassDeclaration(node)) {
      const exported = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      const isDefault = hasModifier(node, ts.SyntaxKind.DefaultKeyword);
      const className = node.name?.text || (isDefault ? 'default' : '<AnonymousClass>');
      addSymbol(className, 'class', node, exported, isDefault);

      if (node.heritageClauses) {
        for (const hc of node.heritageClauses) {
          const rel: 'extends' | 'implements' =
            hc.token === ts.SyntaxKind.ExtendsKeyword ? 'extends' : 'implements';
          for (const exprWithType of hc.types) {
            const targetName = exprWithType.expression.getText(sourceFile).trim();
            if (targetName && !BUILTIN_TYPE_NAMES.has(targetName)) {
              typeReferences.push({
                sourceFile: filePath,
                ownerSymbol: className,
                ownerKind: 'class',
                referencedType: targetName,
                relationship: rel,
                line: getLocation(sourceFile, exprWithType).line,
              });
            }
          }
        }
      }

      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.name) {
          const mName = member.name.getText(sourceFile).replace(/['"`]/g, '');
          addSymbol(mName, 'method', member, false, false, className);
          scopeStack.push(`${className}.${mName}`);
          ts.forEachChild(member, visit);
          scopeStack.pop();
        } else {
          scopeStack.push(className);
          ts.forEachChild(member, visit);
          scopeStack.pop();
        }
      }
      return;
    }

    // 5) Interface declarations + extends
    if (ts.isInterfaceDeclaration(node)) {
      const exported = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      const ifaceName = node.name.text;
      addSymbol(ifaceName, 'interface', node, exported, false);
      if (node.heritageClauses) {
        for (const hc of node.heritageClauses) {
          for (const exprWithType of hc.types) {
            const targetName = exprWithType.expression.getText(sourceFile).trim();
            if (targetName && !BUILTIN_TYPE_NAMES.has(targetName)) {
              typeReferences.push({
                sourceFile: filePath,
                ownerSymbol: ifaceName,
                ownerKind: 'interface',
                referencedType: targetName,
                relationship: 'extends',
                line: getLocation(sourceFile, exprWithType).line,
              });
            }
          }
        }
      }
      for (const member of node.members) {
        collectTypeReferenceNames(member, sourceFile, ifaceName, 'interface', typeReferences);
      }
      return;
    }

    // 6) Type alias declarations
    if (ts.isTypeAliasDeclaration(node)) {
      const exported = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      const typeName = node.name.text;
      addSymbol(typeName, 'type', node, exported, false);
      collectTypeReferenceNames(node.type, sourceFile, typeName, 'type', typeReferences);
      return;
    }

    // 7) Enum declarations
    if (ts.isEnumDeclaration(node)) {
      const exported = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      addSymbol(node.name.text, 'enum', node, exported, false);
      return;
    }

    // 8) Variable statements (exported constants, arrow functions, CommonJS require)
    if (ts.isVariableStatement(node)) {
      const exported = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      for (const decl of node.declarationList.declarations) {
        // CommonJS destructured/plain require('...')
        if (
          decl.initializer &&
          ts.isCallExpression(decl.initializer) &&
          ts.isIdentifier(decl.initializer.expression) &&
          decl.initializer.expression.text === 'require' &&
          decl.initializer.arguments.length >= 1
        ) {
          const spec = extractStringLiteralText(decl.initializer.arguments[0]);
          if (spec) {
            const bindings: AstImportBinding[] = [];
            let defaultImport: string | undefined;
            if (ts.isIdentifier(decl.name)) {
              defaultImport = decl.name.text;
              bindings.push({ imported: 'default', local: decl.name.text, isTypeOnly: false });
            } else if (ts.isObjectBindingPattern(decl.name)) {
              for (const el of decl.name.elements) {
                if (ts.isIdentifier(el.name)) {
                  const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
                  bindings.push({ imported, local: el.name.text, isTypeOnly: false });
                }
              }
            }
            imports.push({
              sourceFile: filePath,
              specifier: spec,
              kind: 'require',
              bindings,
              ...(defaultImport ? { defaultImport } : {}),
              isTypeOnly: false,
              line: getLocation(sourceFile, decl).line,
            });
          }
        }

        if (ts.isIdentifier(decl.name)) {
          const varName = decl.name.text;
          const isFnInit = Boolean(
            decl.initializer &&
              (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
          );
          const isTopLevel = scopeStack.length === 1;
          if (isTopLevel) {
            if (isFnInit) {
              addSymbol(varName, 'function', decl, exported, false);
            } else if (exported) {
              addSymbol(varName, 'variable', decl, true, false);
            } else {
              localDecls.add(varName);
            }
          }
          if (decl.type && isTopLevel) {
            collectTypeReferenceNames(decl.type, sourceFile, varName, isFnInit ? 'function' : 'variable', typeReferences);
          }
          if (decl.initializer && isFnInit) {
            scopeStack.push(varName);
            ts.forEachChild(decl.initializer, visit);
            scopeStack.pop();
            continue;
          }
        }
        ts.forEachChild(decl, visit);
      }
      return;
    }

    // 9) Call expressions: call graph sites, dynamic import(), Express/Router API routes, frontend fetch('/api/...')
    if (ts.isCallExpression(node)) {
      const loc = getLocation(sourceFile, node);
      const expr = node.expression;

      // Dynamic import('...')
      if (expr.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const spec = extractStringLiteralText(node.arguments[0]);
        if (spec) {
          imports.push({
            sourceFile: filePath,
            specifier: spec,
            kind: 'dynamic_import',
            bindings: [],
            isTypeOnly: false,
            line: loc.line,
          });
        }
      } else if (ts.isIdentifier(expr)) {
        const callee = expr.text;
        // Detect frontend fetch('/api/...') or fetchImpl('/api/...')
        if ((callee === 'fetch' || callee === 'fetchImpl' || callee === 'request') && node.arguments.length >= 1) {
          const urlArg = extractStringLiteralText(node.arguments[0]);
          if (urlArg && (urlArg.startsWith('/api') || urlArg.startsWith('./api'))) {
            let method = 'GET';
            const optsArg = node.arguments[1];
            if (optsArg && ts.isObjectLiteralExpression(optsArg)) {
              for (const prop of optsArg.properties) {
                if (
                  ts.isPropertyAssignment(prop) &&
                  ts.isIdentifier(prop.name) &&
                  prop.name.text.toLowerCase() === 'method'
                ) {
                  const mText = extractStringLiteralText(prop.initializer);
                  if (mText) method = mText.toUpperCase();
                }
              }
            }
            frontendApiCalls.push({
              method,
              path: urlArg.replace(/^\.\//, '/'),
              line: loc.line,
            });
          }
        }
        if (callee !== 'require' && callSites.length < MAX_CALL_SITES_PER_FILE) {
          callSites.push({
            sourceFile: filePath,
            callerSymbol: currentCaller(),
            calleeName: callee,
            line: loc.line,
          });
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const propName = expr.name.text;
        const propLower = propName.toLowerCase();
        const objText = ts.isIdentifier(expr.expression) ? expr.expression.text : undefined;

        // Express/Fastify/Hono route registration: app.get('/api/...', ...) or router.post('/...', ...)
        if (
          objText &&
          HTTP_METHODS.has(propLower) &&
          /(app|router|server|fastify|api)/i.test(objText) &&
          node.arguments.length >= 1
        ) {
          const routePath = extractStringLiteralText(node.arguments[0]);
          if (routePath && routePath.startsWith('/')) {
            apiRoutes.push({
              method: propLower.toUpperCase(),
              path: routePath,
              line: loc.line,
            });
          }
        }

        // Axios / HTTP client calls: api.post('/api/...') or axios.get('/api/...')
        if (
          objText &&
          HTTP_METHODS.has(propLower) &&
          /(axios|http|client|fetch)/i.test(objText) &&
          node.arguments.length >= 1
        ) {
          const urlPath = extractStringLiteralText(node.arguments[0]);
          if (urlPath && (urlPath.startsWith('/api') || urlPath.startsWith('./api'))) {
            frontendApiCalls.push({
              method: propLower.toUpperCase(),
              path: urlPath.replace(/^\.\//, '/'),
              line: loc.line,
            });
          }
        }

        if (objText && callSites.length < MAX_CALL_SITES_PER_FILE) {
          callSites.push({
            sourceFile: filePath,
            callerSymbol: currentCaller(),
            qualifier: objText,
            calleeName: propName,
            line: loc.line,
          });
        }
      }
    }

    // 10) `new ClassName(...)` expressions
    if (ts.isNewExpression(node) && callSites.length < MAX_CALL_SITES_PER_FILE) {
      const loc = getLocation(sourceFile, node);
      if (ts.isIdentifier(node.expression)) {
        callSites.push({
          sourceFile: filePath,
          callerSymbol: currentCaller(),
          calleeName: node.expression.text,
          isNewExpression: true,
          line: loc.line,
        });
      } else if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
        callSites.push({
          sourceFile: filePath,
          callerSymbol: currentCaller(),
          qualifier: node.expression.expression.text,
          calleeName: node.expression.name.text,
          isNewExpression: true,
          line: loc.line,
        });
      }
    }

    // 11) Raw HTTP pathname branch detection (`pathname === '/api/...'` in native node:http servers)
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)
    ) {
      const leftText = node.left.getText(sourceFile);
      const rightStr = extractStringLiteralText(node.right);
      if (rightStr && rightStr.startsWith('/api') && /pathname|url|path/i.test(leftText)) {
        const loc = getLocation(sourceFile, node);
        if (!apiRoutes.some((r) => r.path === rightStr && r.line === loc.line)) {
          apiRoutes.push({ method: 'HTTP', path: rightStr, line: loc.line });
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  // Also ensure exported symbols flagged via `export { localName }` are consistently marked
  for (const sym of symbols) {
    if (!sym.parentSymbol && exportedNames.has(sym.name)) {
      sym.exported = true;
    }
  }

  return {
    sourceFile: filePath,
    language,
    contentHash,
    indexedAt,
    lineCount,
    parserStatus,
    symbols,
    exports: Array.from(exportedNames),
    imports,
    callSites,
    typeReferences,
    apiRoutes,
    frontendApiCalls,
    syntaxErrors,
    localDeclarations: Array.from(localDecls),
  };
}
