import path from 'node:path';
import type { AstFileAnalysis, AstImportRecord, AstSymbolKind } from './astIndexer';
import type { MonorepoTopology } from './monorepo';

export interface ResolvedImportEdge {
  sourceFile: string;
  specifier: string;
  targetFile: string | null;
  targetPackage?: string;
  kind: 'internal_file' | 'workspace_package' | 'external_package' | 'unresolved';
  line: number;
  reason?: string;
}

export interface CrossFileSymbolReference {
  sourceFile: string;
  localName: string;
  importedName: string;
  targetFile: string | null;
  targetSymbol: string | null;
  status: 'resolved' | 'unresolved';
  relationship: 'import_ref' | 'reexport_ref';
  line: number;
  reason?: string;
}

export interface TypeRelationshipEdge {
  sourceFile: string;
  ownerSymbol: string;
  ownerKind: AstSymbolKind;
  targetFile: string | null;
  targetType: string;
  relationship: 'extends' | 'implements' | 'type_ref';
  status: 'resolved' | 'unresolved';
  line: number;
}

export interface CallGraphEdge {
  callerFile: string;
  callerSymbol: string;
  calleeFile: string;
  calleeSymbol: string;
  resolutionKind: 'same_file' | 'imported_binding' | 'namespace_import';
  line: number;
}

export interface UnresolvedSymbolRecord {
  sourceFile: string;
  name: string;
  kind: 'import_specifier' | 'imported_symbol' | 'type_reference' | 'call_target';
  line: number;
  reason: string;
}

export interface ProjectAstGraph {
  importEdges: ResolvedImportEdge[];
  crossFileReferences: CrossFileSymbolReference[];
  typeRelationships: TypeRelationshipEdge[];
  callGraph: CallGraphEdge[];
  unresolvedSymbols: UnresolvedSymbolRecord[];
  circularDependencies: string[][];
}

const NODE_BUILTIN_MODULES = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'crypto', 'dgram', 'dns', 'events', 'fs',
  'http', 'http2', 'https', 'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'querystring',
  'readline', 'sqlite', 'stream', 'string_decoder', 'test', 'timers', 'tls', 'tty', 'url', 'util',
  'v8', 'vm', 'worker_threads', 'zlib',
]);

function resolveFileCandidate(basePath: string, allFileSet: Set<string>): string | null {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.mts`,
    `${basePath}.cts`,
    `${basePath}.js`,
    `${basePath}.jsx`,
    `${basePath}.mjs`,
    `${basePath}.cjs`,
    `${basePath}/index.ts`,
    `${basePath}/index.tsx`,
    `${basePath}/index.js`,
    `${basePath}/index.mjs`,
  ];
  for (const c of candidates) {
    if (allFileSet.has(c)) return c;
  }
  if (basePath.endsWith('.js') || basePath.endsWith('.mjs')) {
    const stem = basePath.replace(/\.(m?js)$/, '');
    for (const ext of ['.ts', '.tsx', '.mts']) {
      if (allFileSet.has(`${stem}${ext}`)) return `${stem}${ext}`;
    }
  }
  return null;
}

export function resolveModuleSpecifier(
  sourceFile: string,
  specifier: string,
  allFileSet: Set<string>,
  monorepo?: MonorepoTopology
): {
  targetFile: string | null;
  targetPackage?: string;
  kind: ResolvedImportEdge['kind'];
  reason?: string;
} {
  if (!specifier) {
    return { targetFile: null, kind: 'unresolved', reason: 'Empty module specifier' };
  }

  // 1) Relative import
  if (specifier.startsWith('.')) {
    const dir = path.posix.dirname(sourceFile);
    const joined = path.posix.normalize(path.posix.join(dir, specifier));
    const resolved = resolveFileCandidate(joined, allFileSet);
    if (resolved) {
      return { targetFile: resolved, kind: 'internal_file' };
    }
    return { targetFile: null, kind: 'unresolved', reason: `Relative target not found: ${joined}` };
  }

  // 2) Node built-ins
  const cleanBuiltin = specifier.replace(/^node:/, '').split('/')[0];
  if (specifier.startsWith('node:') || NODE_BUILTIN_MODULES.has(cleanBuiltin)) {
    return { targetFile: null, targetPackage: specifier, kind: 'external_package' };
  }

  // 3) Workspace internal package (exact match or subpath like `@acme/shared/utils`)
  if (monorepo?.packageEntryMap) {
    const pkgNames = Object.keys(monorepo.packageEntryMap).sort((a, b) => b.length - a.length);
    for (const pkgName of pkgNames) {
      if (specifier === pkgName) {
        const entry = monorepo.packageEntryMap[pkgName];
        if (entry?.mainEntry && allFileSet.has(entry.mainEntry)) {
          return { targetFile: entry.mainEntry, targetPackage: pkgName, kind: 'workspace_package' };
        }
        return {
          targetFile: null,
          targetPackage: pkgName,
          kind: 'unresolved',
          reason: `Workspace package "${pkgName}" has no resolvable entry point`,
        };
      }
      if (specifier.startsWith(`${pkgName}/`)) {
        const sub = specifier.slice(pkgName.length + 1);
        const entry = monorepo.packageEntryMap[pkgName];
        const baseCandidates = [
          path.posix.join(entry.rootDir, sub),
          path.posix.join(entry.rootDir, 'src', sub),
        ];
        for (const base of baseCandidates) {
          const resolved = resolveFileCandidate(base, allFileSet);
          if (resolved) {
            return { targetFile: resolved, targetPackage: pkgName, kind: 'workspace_package' };
          }
        }
        return {
          targetFile: null,
          targetPackage: pkgName,
          kind: 'unresolved',
          reason: `Workspace subpath "${specifier}" not found under ${entry.rootDir}`,
        };
      }
    }
  }

  // 4) External npm package
  return { targetFile: null, targetPackage: specifier, kind: 'external_package' };
}

/**
 * Follows barrel re-exports (`export { a } from './b'`, `export * from './c'`) safely with cycle detection
 * to locate the canonical defining file and symbol name.
 */
function resolveExportedSymbolThroughReexports(
  targetFile: string,
  symbolName: string,
  analyses: Map<string, AstFileAnalysis>,
  allFileSet: Set<string>,
  monorepo: MonorepoTopology | undefined,
  visited = new Set<string>()
): { file: string; symbol: string } | null {
  const visitKey = `${targetFile}::${symbolName}`;
  if (visited.has(visitKey)) return null;
  visited.add(visitKey);

  const analysis = analyses.get(targetFile);
  if (!analysis) return null;

  // Direct symbol match (including default export)
  if (symbolName === 'default') {
    const defSym = analysis.symbols.find((s) => s.isDefaultExport);
    if (defSym) return { file: targetFile, symbol: defSym.name };
  }
  const direct = analysis.symbols.find((s) => !s.parentSymbol && s.exported && s.name === symbolName);
  if (direct) {
    return { file: targetFile, symbol: direct.name };
  }

  // Check re-export declarations
  for (const imp of analysis.imports) {
    if (imp.kind !== 'reexport') continue;
    const mod = resolveModuleSpecifier(targetFile, imp.specifier, allFileSet, monorepo);
    if (!mod.targetFile) continue;

    if (imp.isStarExport) {
      const deeper = resolveExportedSymbolThroughReexports(
        mod.targetFile,
        symbolName,
        analyses,
        allFileSet,
        monorepo,
        visited
      );
      if (deeper) return deeper;
    } else {
      const binding = imp.bindings.find((b) => b.local === symbolName);
      if (binding) {
        const deeper = resolveExportedSymbolThroughReexports(
          mod.targetFile,
          binding.imported,
          analyses,
          allFileSet,
          monorepo,
          visited
        );
        if (deeper) return deeper;
      }
    }
  }

  return null;
}

function detectImportCycles(adj: Map<string, string[]>): string[][] {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seenSig = new Set<string>();

  const dfs = (u: string) => {
    color.set(u, GRAY);
    stack.push(u);
    for (const v of adj.get(u) || []) {
      const c = color.get(v) ?? WHITE;
      if (c === GRAY) {
        const idx = stack.indexOf(v);
        if (idx >= 0) {
          const cycle = [...stack.slice(idx), v];
          const canonical = [...cycle.slice(0, -1)].sort().join('->');
          if (!seenSig.has(canonical) && cycles.length < 30) {
            seenSig.add(canonical);
            cycles.push(cycle);
          }
        }
      } else if (c === WHITE) {
        dfs(v);
      }
    }
    stack.pop();
    color.set(u, BLACK);
  };

  for (const node of adj.keys()) {
    if ((color.get(node) ?? WHITE) === WHITE) {
      dfs(node);
    }
  }
  return cycles;
}

/**
 * Builds verified cross-file import edges, symbol references, type/interface relationships,
 * conservative call graph (strictly via local scope or verified import bindings — never by name coincidence),
 * unresolved symbol records, and circular dependency cycles.
 */
export function buildProjectAstGraph(
  analysesList: AstFileAnalysis[],
  allFileSet: Set<string>,
  monorepo?: MonorepoTopology
): ProjectAstGraph {
  const analyses = new Map<string, AstFileAnalysis>();
  for (const a of analysesList) {
    analyses.set(a.sourceFile, a);
  }

  const importEdges: ResolvedImportEdge[] = [];
  const crossFileReferences: CrossFileSymbolReference[] = [];
  const typeRelationships: TypeRelationshipEdge[] = [];
  const callGraph: CallGraphEdge[] = [];
  const unresolvedSymbols: UnresolvedSymbolRecord[] = [];
  const adj = new Map<string, string[]>();

  // Per-file resolved import bindings: localName -> { targetFile, targetSymbol, external }
  type LocalBindingTarget =
    | { kind: 'resolved'; targetFile: string; targetSymbol: string }
    | { kind: 'namespace'; targetFile: string }
    | { kind: 'external'; packageName: string }
    | { kind: 'unresolved'; reason: string };

  const fileBindings = new Map<string, Map<string, LocalBindingTarget>>();

  // Pass 1: Resolve all imports & cross-file symbol references
  for (const analysis of analysesList) {
    const src = analysis.sourceFile;
    const bindingsMap = new Map<string, LocalBindingTarget>();
    fileBindings.set(src, bindingsMap);
    const deps: string[] = [];

    for (const imp of analysis.imports as AstImportRecord[]) {
      const mod = resolveModuleSpecifier(src, imp.specifier, allFileSet, monorepo);
      importEdges.push({
        sourceFile: src,
        specifier: imp.specifier,
        targetFile: mod.targetFile,
        ...(mod.targetPackage ? { targetPackage: mod.targetPackage } : {}),
        kind: mod.kind,
        line: imp.line,
        ...(mod.reason ? { reason: mod.reason } : {}),
      });

      if (mod.targetFile && !deps.includes(mod.targetFile)) {
        deps.push(mod.targetFile);
      }

      if (mod.kind === 'unresolved') {
        unresolvedSymbols.push({
          sourceFile: src,
          name: imp.specifier,
          kind: 'import_specifier',
          line: imp.line,
          reason: mod.reason || 'Module specifier could not be resolved',
        });
        for (const b of imp.bindings) {
          bindingsMap.set(b.local, { kind: 'unresolved', reason: mod.reason || 'Unresolved module' });
          crossFileReferences.push({
            sourceFile: src,
            localName: b.local,
            importedName: b.imported,
            targetFile: null,
            targetSymbol: null,
            status: 'unresolved',
            relationship: imp.kind === 'reexport' ? 'reexport_ref' : 'import_ref',
            line: imp.line,
            reason: mod.reason,
          });
        }
        continue;
      }

      if (mod.kind === 'external_package') {
        if (imp.namespaceImport) {
          bindingsMap.set(imp.namespaceImport, { kind: 'external', packageName: mod.targetPackage || imp.specifier });
        }
        for (const b of imp.bindings) {
          bindingsMap.set(b.local, { kind: 'external', packageName: mod.targetPackage || imp.specifier });
        }
        continue;
      }

      // Internal or workspace file resolved
      const targetFile = mod.targetFile!;
      if (imp.namespaceImport) {
        bindingsMap.set(imp.namespaceImport, { kind: 'namespace', targetFile });
      }

      for (const b of imp.bindings) {
        const resolvedSym = resolveExportedSymbolThroughReexports(
          targetFile,
          b.imported,
          analyses,
          allFileSet,
          monorepo
        );
        if (resolvedSym) {
          bindingsMap.set(b.local, {
            kind: 'resolved',
            targetFile: resolvedSym.file,
            targetSymbol: resolvedSym.symbol,
          });
          crossFileReferences.push({
            sourceFile: src,
            localName: b.local,
            importedName: b.imported,
            targetFile: resolvedSym.file,
            targetSymbol: resolvedSym.symbol,
            status: 'resolved',
            relationship: imp.kind === 'reexport' ? 'reexport_ref' : 'import_ref',
            line: imp.line,
          });
        } else {
          const reason = `Export "${b.imported}" not found in ${targetFile}`;
          bindingsMap.set(b.local, { kind: 'unresolved', reason });
          crossFileReferences.push({
            sourceFile: src,
            localName: b.local,
            importedName: b.imported,
            targetFile,
            targetSymbol: null,
            status: 'unresolved',
            relationship: imp.kind === 'reexport' ? 'reexport_ref' : 'import_ref',
            line: imp.line,
            reason,
          });
          unresolvedSymbols.push({
            sourceFile: src,
            name: b.imported,
            kind: 'imported_symbol',
            line: imp.line,
            reason,
          });
        }
      }
    }

    adj.set(src, deps);
  }

  // Pass 2: Resolve type/interface relationships & conservative call graph
  const callEdgeSeen = new Set<string>();

  for (const analysis of analysesList) {
    const src = analysis.sourceFile;
    const bindingsMap = fileBindings.get(src) ?? new Map<string, LocalBindingTarget>();
    const localCallableOrClass = new Set(
      analysis.symbols
        .filter((s) => !s.parentSymbol && (s.kind === 'function' || s.kind === 'class'))
        .map((s) => s.name)
    );
    const localTypeNames = new Set(
      analysis.symbols
        .filter((s) => !s.parentSymbol && (s.kind === 'interface' || s.kind === 'type' || s.kind === 'class' || s.kind === 'enum'))
        .map((s) => s.name)
    );

    // 2a) Type & interface relationships
    for (const tref of analysis.typeReferences) {
      const baseName = tref.referencedType.split('.')[0];
      if (localTypeNames.has(baseName)) {
        typeRelationships.push({
          sourceFile: src,
          ownerSymbol: tref.ownerSymbol,
          ownerKind: tref.ownerKind,
          targetFile: src,
          targetType: baseName,
          relationship: tref.relationship,
          status: 'resolved',
          line: tref.line,
        });
        continue;
      }
      const binding = bindingsMap.get(baseName);
      if (binding?.kind === 'resolved') {
        typeRelationships.push({
          sourceFile: src,
          ownerSymbol: tref.ownerSymbol,
          ownerKind: tref.ownerKind,
          targetFile: binding.targetFile,
          targetType: binding.targetSymbol,
          relationship: tref.relationship,
          status: 'resolved',
          line: tref.line,
        });
      } else if (binding?.kind === 'external') {
        // External package type (not an error, skip unresolved noise)
      } else if (binding?.kind === 'namespace') {
        const subType = tref.referencedType.split('.')[1];
        const resolvedSub = subType
          ? resolveExportedSymbolThroughReexports(binding.targetFile, subType, analyses, allFileSet, monorepo)
          : null;
        typeRelationships.push({
          sourceFile: src,
          ownerSymbol: tref.ownerSymbol,
          ownerKind: tref.ownerKind,
          targetFile: resolvedSub?.file ?? binding.targetFile,
          targetType: resolvedSub?.symbol ?? tref.referencedType,
          relationship: tref.relationship,
          status: resolvedSub ? 'resolved' : 'unresolved',
          line: tref.line,
        });
      } else {
        // Unresolved type reference (do NOT fabricate a cross-file match by name!)
        typeRelationships.push({
          sourceFile: src,
          ownerSymbol: tref.ownerSymbol,
          ownerKind: tref.ownerKind,
          targetFile: null,
          targetType: tref.referencedType,
          relationship: tref.relationship,
          status: 'unresolved',
          line: tref.line,
        });
        unresolvedSymbols.push({
          sourceFile: src,
          name: tref.referencedType,
          kind: 'type_reference',
          line: tref.line,
          reason: `Type "${tref.referencedType}" is not declared locally or imported in ${src}`,
        });
      }
    }

    // 2b) Conservative Call Graph — strictly local declaration OR verified import/namespace binding
    for (const cs of analysis.callSites) {
      if (!cs.qualifier) {
        // Direct call: `foo(...)` or `new Foo(...)`
        if (localCallableOrClass.has(cs.calleeName)) {
          const sig = `${src}:${cs.callerSymbol}->${src}:${cs.calleeName}`;
          if (!callEdgeSeen.has(sig)) {
            callEdgeSeen.add(sig);
            callGraph.push({
              callerFile: src,
              callerSymbol: cs.callerSymbol,
              calleeFile: src,
              calleeSymbol: cs.calleeName,
              resolutionKind: 'same_file',
              line: cs.line,
            });
          }
          continue;
        }
        const binding = bindingsMap.get(cs.calleeName);
        if (binding?.kind === 'resolved') {
          const sig = `${src}:${cs.callerSymbol}->${binding.targetFile}:${binding.targetSymbol}`;
          if (!callEdgeSeen.has(sig)) {
            callEdgeSeen.add(sig);
            callGraph.push({
              callerFile: src,
              callerSymbol: cs.callerSymbol,
              calleeFile: binding.targetFile,
              calleeSymbol: binding.targetSymbol,
              resolutionKind: 'imported_binding',
              line: cs.line,
            });
          }
        } else if (binding?.kind === 'unresolved') {
          unresolvedSymbols.push({
            sourceFile: src,
            name: cs.calleeName,
            kind: 'call_target',
            line: cs.line,
            reason: binding.reason,
          });
        }
        // NOTE: Unbound identifiers (builtins, globals, or functions from other files NOT imported here)
        // NEVER produce a guessed call edge!
      } else {
        // Qualified call: `ns.fn(...)` where `ns` is a verified namespace import (`import * as ns from './mod'`)
        const qBinding = bindingsMap.get(cs.qualifier);
        if (qBinding?.kind === 'namespace') {
          const resolvedSub = resolveExportedSymbolThroughReexports(
            qBinding.targetFile,
            cs.calleeName,
            analyses,
            allFileSet,
            monorepo
          );
          if (resolvedSub) {
            const sig = `${src}:${cs.callerSymbol}->${resolvedSub.file}:${resolvedSub.symbol}`;
            if (!callEdgeSeen.has(sig)) {
              callEdgeSeen.add(sig);
              callGraph.push({
                callerFile: src,
                callerSymbol: cs.callerSymbol,
                calleeFile: resolvedSub.file,
                calleeSymbol: resolvedSub.symbol,
                resolutionKind: 'namespace_import',
                line: cs.line,
              });
            }
          } else {
            unresolvedSymbols.push({
              sourceFile: src,
              name: `${cs.qualifier}.${cs.calleeName}`,
              kind: 'call_target',
              line: cs.line,
              reason: `Namespace member "${cs.calleeName}" not exported by ${qBinding.targetFile}`,
            });
          }
        }
      }
    }
  }

  const circularDependencies = detectImportCycles(adj);

  return {
    importEdges,
    crossFileReferences,
    typeRelationships,
    callGraph,
    unresolvedSymbols: unresolvedSymbols.slice(0, 200),
    circularDependencies,
  };
}
