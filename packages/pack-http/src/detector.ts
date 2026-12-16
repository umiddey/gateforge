/**
 * Generic HTTP exposure pack detector (plan phase 4, ADR 0003 D1/D2).
 *
 * Discovers externally-reachable HTTP artifacts in TypeScript/JavaScript
 * sources and emits classification signals ONLY — routes are EVIDENCE,
 * never business resources (red-team round 2): a route resource carrying
 * the path-derived bare name would collide with the converged table at
 * the same plane-qualified id (DUPLICATE_BOUND_RESOURCE_ID). The
 * artifact's identity lives in its signals' locations:
 *
 *   - Server routes: Express `app.get('/path', …)` / `router.post(…)`,
 *     Fastify and Hono registrations (import-disambiguated, mirroring
 *     pack-auth's convention), and NestJS `@Controller('prefix')` +
 *     `@Get('suffix')` decorators.
 *   - Frontend API-client calls resolved through the bounded static
 *     dataflow in `client-calls.ts` (plan phase 3): direct literal
 *     `fetch`/Axios, `fetch(url, { method })`, Axios instances and
 *     config objects, configured client symbols, pure URL builders,
 *     module constants (local and imported within the scanned set),
 *     and simple single-return wrapper functions. A modeled
 *     `axios.create` creation with a proven literal `baseURL` joins the
 *     base into the emitted `normalizedPath` (`rawPath` stays as
 *     written); unprovable bases join nothing, byte-identically.
 *     Computed methods, arbitrary concatenation, environment-dependent
 *     hosts, and wrapper flows outside the model emit typed unresolved
 *     entries — they never disappear and never default to GET.
 *
 * Both sides additionally emit `http.contract` evidence facts (ADR 0004
 * D1) — one per server artifact and one per frontend callsite — which the
 * engine's endpoint compiler joins by canonical method + positional path.
 * Facts are engine-owned evidence-only resources: never business
 * resources, never classified directly.
 *
 * Signals (dogfood remediation phase 4): NONE. This pack once minted
 * `exposure`/`lifecycle.<op>` signals targeted at the PATH-DERIVED
 * resource name (last non-parameter path segment); in real repos those
 * names are guesses that mostly match no discovered resource (route
 * `/absences` vs table `employee_absences`), and every minted signal
 * surfaced as a STALE_SIGNAL_TARGET blocker while adding no information:
 * unknown exposure already defaults user-facing and unknown lifecycle
 * operations already default enabled (ADR 0003 D5). Route→resource
 * linkage is the CLI endpoint compiler's exclusive job
 * (`derivePathResourceName` + schema-symbol/handler corroboration, with
 * typed ENDPOINT_RESOURCE_LINK_UNRESOLVED blocks for ambiguity); the
 * schema symbols and handler names this pack discovers travel on the
 * `http.contract` facts the compiler corroborates against. Core's
 * STALE_SIGNAL_TARGET detection remains for genuinely stale authority
 * signals (declaration markers, adapter bindings, read-only
 * declarations) — this pack simply no longer produces false targets.
 *
 * No negative proof exists anywhere in this pack (plan §4.3: no
 * regex-only negative proof, no "not found means internal"); it never
 * writes classifications, only evidence.
 *
 * Determinism: pure over (paths, file bytes); no clock, no network;
 * output sorted by resource id; signals sorted by canonical JSON.
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, relative, sep } from 'node:path';
import type { DiscoverContext, DiscoveryOutcome } from '@gate-forge/plugin-protocol';
import type { z } from 'zod';
import { LocationSchema } from '@gate-forge/core';
import {
  HTTP_CONTRACT_KIND,
  normalizeHttpMethod,
  normalizeHttpPath,
  type HttpContractFact,
  type HttpLocation,
} from '@gate-forge/http-contract';
import {
  activeClientSymbolNamesIn,
  fileInServerScanRoots,
  parseClientScanConfigDocument,
  createClientCallScanner,
  type ClientCall,
  type ClientScanConfig,
} from './client-calls.js';
import { PACK_VERSION } from './version.js';

/** Inferred location shape (file, 1-based line, 0-based col). */
type Location = z.infer<typeof LocationSchema>;

/** Detector contract: `discover(paths, context?)` is sync (pure over file bytes). */
export interface HttpDetector {
  discover(paths: readonly string[], context?: DiscoverContext): DiscoveryOutcome;
}

/** Options for {@link createHttpDetector}. */
export interface HttpDetectorOptions {
  /**
   * Repo root for repo-relative `source` paths (default: `process.cwd()` AT
   * DISCOVER TIME — the default export is created at module import, so a
   * factory-time capture would pin the loader's cwd and grade the user's
   * worktree instead of the gated candidate checkout).
   */
  root?: string;
  /** Client-scan configuration (declarates resolvable APIs, ADR 0004 D6). */
  clientScan?: ClientScanConfig;
}

/** Where an externally-reachable artifact was found. */
export type HttpOrigin = 'express' | 'fastify' | 'hono' | 'nestjs' | 'fetch' | 'axios';

/** One discovered HTTP artifact before resource/signal construction. */
interface HttpArtifact {
  /** HTTP method, upper-cased (`''` for method-less client calls). */
  method: string;
  /** Literal route/URL path as written. */
  path: string;
  origin: HttpOrigin;
  file: string;
  line: number;
  col: number;
  /**
   * Named handler reference (`app.get('/x', listAccounts)`) when the
   * registration passes a bare identifier — linkage evidence (ADR 0004
   * D5). Inline arrows/functions carry no name and stay absent.
   */
  handler?: string;
}

/** Directories the detector never descends into. */
const SKIP_DIR_NAMES: Record<string, true> = {
  node_modules: true,
  dist: true,
  build: true,
  coverage: true,
  '.git': true,
  '.next': true,
  '.turbo': true,
  '.cache': true,
  out: true,
  __pycache__: true,
};

/** Scanned source extensions. */
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

/** Recursively resolves repo-relative input paths to source files. */
function resolveInputs(paths: readonly string[], root: string): string[] {
  const files: string[] = [];
  for (const rel of paths) {
    if (rel.includes('..') || resolve(root, rel) === root) continue;
    const absolute = resolve(root, rel);
    let stat;
    try {
      // lstat (NOT stat): recognize a final symlink without following it.
      stat = lstatSync(absolute);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) {
      // SKIP silently — mirrors the CLI walker's symlink rule. A symlink
      // target lies outside the repository's real source tree, so
      // following it would scan content the repo does not own, and a
      // dangling link hides nothing (no target content exists): skipping
      // closes no scan-scope hole.
      continue;
    }
    if (stat.isDirectory()) {
      let entries: string[] = [];
      try {
        entries = readdirSync(absolute);
      } catch {
        // Silent on purpose: the CLI's expandIncludePaths walk already
        // fail-closes (ExpandError → SCAN_PATH_UNREADABLE) on unreadable
        // directories and stat failures, so this pass can never be the
        // last line of defense — it only narrows an already-proven scope.
        continue;
      }
      const nested = entries
        .filter((entry) => SKIP_DIR_NAMES[entry] !== true)
        .map((entry) => `${rel}/${entry}`);
      files.push(...resolveInputs(nested, root));
      continue;
    }
    if (SOURCE_EXTENSIONS.some((ext) => rel.endsWith(ext))) files.push(absolute);
  }
  return files.sort();
}

/** Line/column (1-based line, 0-based col) of a text index. */
function lineColumnFor(text: string, index: number): { line: number; col: number } {
  const before = text.slice(0, Math.max(index, 0));
  const lines = before.split('\n');
  return { line: lines.length, col: (lines[lines.length - 1] ?? '').length };
}

/**
 * Scans one file's text for server route registrations. Express/Fastify/
 * Hono share the `app|server|router|api.<method>( '<path>' …` shape;
 * framework attribution follows the module the file imports (pack-auth
 * convention — without import disambiguation the first scanner wins and
 * wrong attribution leaks across frameworks).
 *
 * `app`/`server`/`router` are server names by convention. `api` is NOT:
 * it is the axios/playwright/fetch-client spelling (`api.get('/x')` in an
 * e2e spec, `api.post('/x', body)` in an api-client module), and reading
 * it as a registration minted a SERVER ROUTE out of a test-suite or
 * frontend call site — an endpoint located in a spec file and attributed
 * to a path no server registers. `api.<verb>` therefore counts as a
 * registration only where the file shows server-framework evidence (it
 * imports express, fastify, or hono): a server's own `api` router does.
 * Everything else about the shape is unchanged.
 */
function scanServerRoutes(
  text: string,
  file: string,
  clientSymbols: readonly string[] = [],
): HttpArtifact[] {
  const out: HttpArtifact[] = [];
  let origin: HttpOrigin = 'express';
  if (/\bfrom\s+['"]hono['"]/.test(text) || /\brequire\(\s*['"]hono['"]/.test(text)) {
    origin = 'hono';
  } else if (/\bfrom\s+['"]fastify['"]/.test(text) || /\brequire\(\s*['"]fastify['"]/.test(text)) {
    origin = 'fastify';
  }
  const serverFramework =
    origin !== 'express' ||
    /\bfrom\s+['"]express['"]/.test(text) ||
    /\brequire\(\s*['"]express['"]/.test(text);
  const registration =
    /\b(app|server|router|api)\.(get|post|put|patch|delete|all)\(\s*(['"`])([^'"`]+)\3(?:\s*,\s*([A-Za-z_$][\w$]*)\s*[),])?/g;
  let match: RegExpExecArray | null;
  while ((match = registration.exec(text)) !== null) {
    const receiver = match[1] ?? '';
    if (clientSymbols.includes(receiver)) continue;
    if (receiver === 'api' && !serverFramework) continue;
    const method = (match[2] ?? '').toUpperCase();
    const path = match[4] ?? '';
    if (path.length === 0) continue;
    const handler = match[5];
    const { line, col } = lineColumnFor(text, match.index);
    out.push({ method, path, origin, file, line, col, ...(handler !== undefined ? { handler } : {}) });
  }
  return out;
}

/** Scans one file's text for NestJS `@Controller` + `@Get`/`@Post` pairs. */
function scanNestControllers(text: string, file: string): HttpArtifact[] {
  const out: HttpArtifact[] = [];
  const controller = /@Controller\(\s*(['"`])([^'"`]*)\1\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = controller.exec(text)) !== null) {
    const prefix = match[2] ?? '';
    // The controller body spans until the next @Controller or EOF.
    const bodyStart = match.index + (match[0]?.length ?? 0);
    const nextController = text.slice(bodyStart).search(/@Controller\(/);
    const body = text.slice(bodyStart, nextController === -1 ? undefined : bodyStart + nextController);
    const methodDecorator = /@(Get|Post|Put|Patch|Delete|All)\(\s*(['"`])?([^'"`)]*)\2?\s*\)/g;
    let methodMatch: RegExpExecArray | null;
    while ((methodMatch = methodDecorator.exec(body)) !== null) {
      const method = (methodMatch[1] ?? '').toUpperCase();
      const suffix = methodMatch[3] ?? '';
      const path = `/${prefix}/${suffix}`.replace(/\/+$/, '');
      if (path === '/') continue;
      const absoluteIndex = bodyStart + (methodMatch.index ?? 0);
      const { line, col } = lineColumnFor(text, absoluteIndex);
      out.push({ method, path, origin: 'nestjs', file, line, col });
    }
  }
  return out;
}


/**
 * Creates the discover-capable detector module. The default export of
 * the pack is `createHttpDetector()` — the CLI in-process contract.
 *
 * Args:
 *   options: Optional root override for repo-relative `source` paths.
 *
 * Returns:
 *   HttpDetector: the pinned `{ discover(paths) }` module.
 */
export function createHttpDetector(options: HttpDetectorOptions = {}): HttpDetector {
  return {
    discover(paths, context) {
      if (paths.length === 0) {
        return { resources: [], unresolved: [], findings: [], classificationSignals: [], scannedPaths: [] };
      }
      // The repo root AND the owner section are resolved per discover
      // call unless the caller pinned them: `gateforge check --staged` moves
      // the process cwd to the staged candidate checkout before discovery
      // runs, so the gated repository is the one in force here, not whatever
      // root was current when this instance was created. Since 0.11.0 the
      // client-scan settings arrive as the host's parsed `scan.httpClients`
      // section (0.11.0: they used to be read from
      // `.gateforge/http-clients.json`, which no command reads anymore).
      const root = options.root ?? context?.root ?? process.cwd();
      const clientScan =
        options.clientScan ??
        parseClientScanConfigDocument(context?.sections.httpClients, 'scan.httpClients');
      const files = resolveInputs(paths, root);
      const artifacts: HttpArtifact[] = [];
      const findings: Array<{ code: string; detail: string; locations: Location[] }> = [];
      const scanned: string[] = [];
      const texts = new Map<string, string>();
      for (const file of files) {
        let text: string;
        try {
          text = readFileSync(file, 'utf8');
        } catch (error) {
          const source = relative(root, file).split(sep).join('/');
          findings.push({
            code: 'SOURCE_READ_ERROR',
            detail: `failed to read '${source}': ${error instanceof Error ? error.message : String(error)}`,
            locations: [{ file: source, line: 1, col: 0 }],
          });
          continue;
        }
        const sourceRel = relative(root, file).split(sep).join('/');
        scanned.push(sourceRel);
        texts.set(sourceRel, text);
        // Server-route scan scoping (phase 3): generic route regexes and
        // NestJS decorators apply ONLY inside serverScanRoots — another
        // repo discovered false http.endpoint resources inside tests/e2e
        // because test-harness mock servers matched the generic shape,
        // and test servers are not product routes. Files outside the
        // roots yield no server artifacts at all (they still count as
        // scanned: the walk read them; scoping narrows facts, not
        // coverage reporting).
        if (fileInServerScanRoots(clientScan, sourceRel)) {
          // Client-symbol disambiguation stays scope-aware: a symbol
          // admits this file only where its scoping does (see
          // activeClientSymbolNamesIn) — out of client scope,
          // `api.get('/x', handler)` can only be a router registration.
          for (const artifact of scanServerRoutes(text, file, activeClientSymbolNamesIn(clientScan, sourceRel))) {
            artifacts.push(artifact);
          }
          for (const artifact of scanNestControllers(text, file)) artifacts.push(artifact);
        }
      }
      artifacts.sort((a, b) => {
        const keyA = `${a.file}:${a.line}:${a.col}:${a.method}:${a.path}:${a.origin}`;
        const keyB = `${b.file}:${b.line}:${b.col}:${b.method}:${b.path}:${b.origin}`;
        return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
      });

      // Routes are EVIDENCE, not business resources (red-team round 2):
      // emitting a classifiable resource with the path-derived bare name
      // would collide with the converged table at the same plane-
      // qualified id, and (phase 4) no classification signals are minted:
      // a path-derived target is a guess that mostly names no discovered
      // resource (STALE_SIGNAL_TARGET noise). The contract facts below
      // carry raw/canonical paths, schema symbols, and handler names to
      // the endpoint compiler — the sole sanctioned linkage mechanism.
      const resources: ContractResource[] = [];
      const unresolved: Array<{ code: string; detail: string; location: HttpLocation }> = [];
      for (const artifact of artifacts) {
        const sourceRel = relative(root, artifact.file).split(sep).join('/');
        const location: Location = { file: sourceRel, line: artifact.line, col: artifact.col };
        // Catch-all registrations (app.all/*) are exposure-only evidence:
        // they prove reachability but no concrete method, so they emit no
        // contract fact and no block.
        if (!['all', 'any', '*'].includes(artifact.method.toLowerCase())) {
          const fact = contractFactFromArtifact(artifact, sourceRel, location, artifact.handler);
          if (fact.ok) resources.push(fact.resource);
          else unresolved.push(fact.unresolved);
        }
      }

      // Frontend calls: bounded static dataflow (client-calls.ts) — one
      // fact per source callsite. Every scanned file is offered as an
      // import-resolution target, but clientScanRoots fact emission is
      // enforced inside scanClientCalls: files outside the roots return
      // empty there (no facts, no unresolved entries) while still
      // resolving product imports.
      const scanner = createClientCallScanner(clientScan, texts);
      for (const sourceRel of [...texts.keys()].sort(compareStringsHttp)) {
        const text = texts.get(sourceRel);
        if (text === undefined) continue;
        const result = scanner.scan(sourceRel, text);
        for (const clientCall of result.calls) {
          const fact = contractFactFromClientCall(clientCall, sourceRel);
          if (fact.ok) resources.push(fact.resource);
          else unresolved.push(fact.unresolved);
        }
        unresolved.push(...result.unresolved);
      }

      resources.sort((a, b) => compareStringsHttp(String(a['id']), String(b['id'])));
      unresolved.sort(
        (a, b) =>
          compareStringsHttp(a.location.file, b.location.file) ||
          a.location.line - b.location.line ||
          a.location.col - b.location.col ||
          compareStringsHttp(a.code, b.code) ||
          compareStringsHttp(a.detail, b.detail),
      );
      findings.sort((a, b) => a.detail < b.detail ? -1 : a.detail > b.detail ? 1 : 0);
      // classificationSignals stays in the wire shape (protocol contract)
      // and is always empty: this pack mints NO classification signals.
      return { resources, unresolved, findings, classificationSignals: [], scannedPaths: scanned.sort(compareStringsHttp) };
    },
  };
}

interface ContractResource {
  schemaVersion: 1;
  kind: typeof HTTP_CONTRACT_KIND;
  source: string;
  location: HttpLocation;
  detectorVersion: string;
  attributes: Record<string, unknown>;
  id: string;
}

type FactOutcome =
  | { ok: true; resource: ContractResource }
  | { ok: false; unresolved: { code: string; detail: string; location: HttpLocation } };

function contractFactFromArtifact(
  artifact: HttpArtifact,
  sourceRel: string,
  location: Location,
  handler?: string,
): FactOutcome {
  return buildFact({
    role: 'server-route',
    method: artifact.method,
    rawPath: artifact.path,
    framework: artifact.origin,
    handler,
    file: sourceRel,
    location,
    idSuffix: `${sourceRel}:${artifact.line}:${artifact.col}:${artifact.method}`,
  });
}

function contractFactFromClientCall(
  clientCall: ClientCall,
  sourceRel: string,
): FactOutcome {
  const location: HttpLocation = {
    file: clientCall.location.file,
    line: clientCall.location.line,
    col: clientCall.location.col,
  };
  return buildFact({
    role: 'frontend-call',
    method: clientCall.method,
    rawPath: clientCall.rawPath,
    // baseURL-joined calls (phase 3) canonicalize the JOINED path — the
    // instance prefix is real at runtime. rawPath stays exactly as
    // written for provenance. Without a joined base this is undefined
    // and buildFact normalizes rawPath exactly as before (byte-identical).
    canonicalPath: clientCall.joinedBaseURL === undefined ? undefined : clientCall.canonicalPath,
    framework: clientCall.framework,
    file: sourceRel,
    location,
    idSuffix: `${sourceRel}:${clientCall.location.line}:${clientCall.location.col}${clientCall.idDisambiguator === undefined ? '' : `:${clientCall.idDisambiguator}`}`,
    callsites: [`${clientCall.location.file}:${clientCall.location.line}:${clientCall.location.col}`],
    // The response fields this call site reads (plan 2026-09-25 Phase 4b
    // item 5). Omitted entirely when the code reads none, so a call
    // without a read emits exactly the bytes it emitted before.
    ...(clientCall.responseReads === undefined ? {} : { responseReads: clientCall.responseReads }),
  });
}

function buildFact(input: {
  role: 'server-route' | 'frontend-call';
  method: string;
  rawPath: string;
  /**
   * Precomputed canonical path from the client dataflow (already
   * normalizeHttpPath-approved, including the joined instance baseURL
   * and sameOriginHosts); used verbatim as `normalizedPath`. Absent:
   * normalize {@link rawPath} here, exactly as before.
   */
  canonicalPath?: string;
  framework: string;
  handler?: string;
  file: string;
  location: HttpLocation;
  idSuffix: string;
  callsites?: string[];
  responseReads?: ReadonlyArray<{
    field: string;
    location: { file: string; line: number; col: number };
    chain?: number;
  }>;
}): FactOutcome {
  const method = normalizeHttpMethod(input.method);
  if (method === null) {
    return {
      ok: false,
      unresolved: {
        code: 'HTTP_METHOD_DYNAMIC',
        detail: `artifact in ${input.file} carries method '${input.method}' that cannot be proven`,
        location: input.location,
      },
    };
  }
  const canonical =
    input.canonicalPath !== undefined
      ? { ok: true as const, canonical: input.canonicalPath }
      : normalizeHttpPath(input.rawPath);
  if (!canonical.ok) {
    return {
      ok: false,
      unresolved: {
        code: 'HTTP_PATH_DYNAMIC',
        detail: `path '${input.rawPath}' in ${input.file}: ${canonical.detail}`,
        location: input.location,
      },
    };
  }
  const attributes: Record<string, unknown> = {
    role: input.role,
    method,
    normalizedPath: canonical.canonical,
    rawPath: input.rawPath,
    framework: input.framework,
  };
  if (input.callsites !== undefined) attributes['callsites'] = input.callsites;
  if (input.responseReads !== undefined) {
    attributes['responseReads'] = input.responseReads.map((read) => ({
      field: read.field,
      location: { file: read.location.file, line: read.location.line, col: read.location.col },
      ...(read.chain === undefined ? {} : { chain: read.chain }),
    }));
  }
  if (input.handler !== undefined && input.handler.length > 0) attributes['handlerSymbol'] = input.handler;
  return {
    ok: true,
    resource: {
      schemaVersion: 1,
      kind: HTTP_CONTRACT_KIND,
      source: input.file,
      location: input.location,
      detectorVersion: PACK_VERSION,
      attributes,
      id: `http.contract:${input.idSuffix}`,
    },
  };
}

/** Codepoint sort for reported coverage paths. */
function compareStringsHttp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
