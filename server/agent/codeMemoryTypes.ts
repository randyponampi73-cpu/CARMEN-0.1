import type {
  AstCallSite,
  AstFrontendApiCallEvidence,
  AstImportRecord,
  AstParserStatus,
  AstSymbolRecord,
  AstSyntaxDiagnostic,
  AstTypeReference,
} from './astIndexer';

export interface IndexedSqlTable {
  name: string;
  columns: string[];
}

export interface IndexedApiRoute {
  method: string;
  path: string;
  line?: number;
}

export interface IndexedFileEntry {
  path: string;
  language: string;
  lineCount: number;
  hash: string;
  exports: string[];
  imports: string[];
  importedBy: string[];
  sqlTables: IndexedSqlTable[];
  apiRoutes: IndexedApiRoute[];
  // Phase 2 AST & architectural provenance fields (optional for backward compatibility with older rows)
  parserStatus?: AstParserStatus;
  indexedAt?: string;
  packageName?: string;
  symbols?: AstSymbolRecord[];
  astImports?: AstImportRecord[];
  callSites?: AstCallSite[];
  typeReferences?: AstTypeReference[];
  frontendApiCalls?: AstFrontendApiCallEvidence[];
  sqlTableRefs?: string[];
  syntaxErrors?: AstSyntaxDiagnostic[];
  localDeclarations?: string[];
}
