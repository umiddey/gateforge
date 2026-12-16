import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createSqlalchemyDetector } from '../src/detector.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const F1 = join(HERE, 'fixtures', 'reachability');
const F2 = join(HERE, 'fixtures', 'reachability-rules');
const ALL = [
  { category: 'migration', detector: 'gateforge.pack-sqlalchemy' },
  { category: 'maintenance-command', detector: 'gateforge.pack-sqlalchemy' },
  { category: 'worker', detector: 'gateforge.pack-sqlalchemy' },
];

interface Sig {
  dimension?: string;
  assertion?: string;
  basis?: string;
  location?: unknown;
  target?: { resourceName?: string; symbol?: string };
}

function filesUnder(root: string, suffix = '.py'): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith(suffix)) out.push(relative(root, full));
    }
  };
  walk(root);
  return out.sort();
}

async function discover(
  root: string,
  sections?: Record<string, unknown>,
  command?: readonly string[],
  paths: string[] = filesUnder(root),
): Promise<Sig[]> {
  const detector = createSqlalchemyDetector({ command });
  const previous = process.cwd();
  process.chdir(root);
  try {
    const context = sections === undefined ? undefined : { sections };
    const result = await detector.discover(paths, context as never);
    return (result.classificationSignals ?? []) as Sig[];
  } finally {
    process.chdir(previous);
  }
}

const internality = (sigs: Sig[]) => sigs.filter((s) => s.dimension === 'internality');
const unreferenced = (sigs: Sig[]) => internality(sigs).filter((s) => s.assertion === 'unreferenced');

function hits(sigs: Sig[], table: string, cls?: string): Sig[] {
  const clsRe = cls === undefined ? undefined : new RegExp(`(^|[.:/])${cls}$`);
  return internality(sigs).filter(
    (s) => s.target?.resourceName === table || (clsRe !== undefined && clsRe.test(s.target?.symbol ?? '')),
  );
}

describe('fixture 1: internal reachability positives and pins', () => {
  it('R1 seed_codes is migration at upgrade in 0001_seed.py', async () => {
    const sigs = await discover(F1, { trustedInternalEntryPoints: ALL });
    const found = hits(sigs, 'seed_codes');
    expect(found).toHaveLength(1);
    expect(found[0]?.assertion).toBe('migration');
    expect(found[0]?.basis).toBe('code-positive');
    expect(JSON.stringify(found[0]?.location)).toContain('migrations/versions/0001_seed.py');
    const loc = found[0]?.location as { file: string; line: number };
    const revisionFile = 'migrations/versions/0001_seed.py';
    const defLine = readFileSync(join(F1, revisionFile), 'utf8').split('\n').findIndex((l) => l.startsWith('def upgrade(')) + 1;
    expect(defLine).toBeGreaterThan(0);
    expect(loc.file.endsWith(revisionFile)).toBe(true);
    expect(loc.line).toBe(defLine);
  });

  it('R2 ExportLog is worker at nightly_export in app/tasks.py, symbol-only target', async () => {
    const sigs = await discover(F1, { trustedInternalEntryPoints: ALL });
    const found = hits(sigs, 'export_logs', 'ExportLog');
    expect(found).toHaveLength(1);
    expect(found[0]?.assertion).toBe('worker');
    expect(JSON.stringify(found[0]?.location)).toContain('app/tasks.py');
    expect(found[0]?.target).not.toHaveProperty('resourceName');
  });

  it('R3 ledger_entries is maintenance-command in rebuild_ledger.py', async () => {
    const sigs = await discover(F1, { trustedInternalEntryPoints: ALL });
    const found = hits(sigs, 'ledger_entries', 'LedgerEntry');
    expect(found).toHaveLength(1);
    expect(found[0]?.assertion).toBe('maintenance-command');
    expect(JSON.stringify(found[0]?.location)).toContain('scripts/maintenance/rebuild_ledger.py');
  });

  it('R4 orphan_rows, route_notes, indirect_rows, dup_rows get no signal', async () => {
    const sigs = await discover(F1, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'orphan_rows', 'OrphanRow')).toHaveLength(0);
    expect(hits(sigs, 'route_notes', 'RouteNote')).toHaveLength(0);
    expect(hits(sigs, 'indirect_rows', 'IndirectRow')).toHaveLength(0);
    expect(hits(sigs, 'dup_rows')).toHaveLength(0);
  });

  it('R5 no section, empty array, or detector-less binding gives zero signals and identical output', async () => {
    const none = await discover(F1);
    const empty = await discover(F1, { trustedInternalEntryPoints: [] });
    const noDetector = await discover(F1, { trustedInternalEntryPoints: [{ category: 'migration' }] });
    expect(internality(none)).toHaveLength(0);
    expect(internality(empty)).toHaveLength(0);
    expect(internality(noDetector)).toHaveLength(0);
    expect(JSON.stringify(noDetector)).toBe(JSON.stringify(none));
  });

  it('R6 binding only migration yields only the seed_codes signal', async () => {
    const sigs = await discover(F1, {
      trustedInternalEntryPoints: [{ category: 'migration', detector: 'gateforge.pack-sqlalchemy' }],
    });
    expect(internality(sigs).length).toBeGreaterThan(0);
    for (const s of internality(sigs)) expect(s.assertion).toBe('migration');
    expect(hits(sigs, 'export_logs', 'ExportLog')).toHaveLength(0);
    expect(hits(sigs, 'ledger_entries', 'LedgerEntry')).toHaveLength(0);
  });

  it('R7 two runs are byte-identical', async () => {
    const a = await discover(F1, { trustedInternalEntryPoints: ALL });
    const b = await discover(F1, { trustedInternalEntryPoints: ALL });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('R8 malformed sections reject naming trustedInternalEntryPoints', async () => {
    await expect(
      discover(F1, { trustedInternalEntryPoints: { 'gateforge.pack-sqlalchemy': 'migration' } }),
    ).rejects.toThrow(/trustedInternalEntryPoints/);
    await expect(
      discover(F1, { trustedInternalEntryPoints: [{ category: 'migrate', detector: 'gateforge.pack-sqlalchemy' }] }),
    ).rejects.toThrow(/trustedInternalEntryPoints/);
  });

  it('R9 dedupe_codes.py gives no signal', async () => {
    const sigs = await discover(F1, { trustedInternalEntryPoints: ALL });
    expect(internality(sigs).filter((s) => JSON.stringify(s.location).includes('dedupe_codes.py'))).toHaveLength(0);
  });

  it('R10 serve_api.py gives no signal', async () => {
    const sigs = await discover(F1, { trustedInternalEntryPoints: ALL });
    expect(internality(sigs).filter((s) => JSON.stringify(s.location).includes('serve_api.py'))).toHaveLength(0);
  });
});

describe('unit: trustedInternalEntryPoints validation', () => {
  it('R45 empty category rejects', async () => {
    await expect(
      discover(F1, { trustedInternalEntryPoints: [{ category: '', detector: 'gateforge.pack-sqlalchemy' }] }),
    ).rejects.toThrow(/trustedInternalEntryPoints/);
  });

  it('R46 foreign detector is dropped without rejection', async () => {
    const sigs = await discover(F1, {
      trustedInternalEntryPoints: [{ category: 'migration', detector: 'other.detector' }],
    });
    expect(internality(sigs)).toHaveLength(0);
  });

  it('R65 null element rejects', async () => {
    await expect(discover(F1, { trustedInternalEntryPoints: [null] })).rejects.toThrow(/trustedInternalEntryPoints/);
  });

  it('R66 non-string category rejects', async () => {
    await expect(
      discover(F1, { trustedInternalEntryPoints: [{ category: 7, detector: 'gateforge.pack-sqlalchemy' }] }),
    ).rejects.toThrow(/trustedInternalEntryPoints/);
  });

  it('R67 uppercase category rejects', async () => {
    await expect(
      discover(F1, { trustedInternalEntryPoints: [{ category: 'Migration', detector: 'gateforge.pack-sqlalchemy' }] }),
    ).rejects.toThrow(/trustedInternalEntryPoints/);
  });

  it('R68 one valid plus one invalid element rejects the whole section', async () => {
    await expect(
      discover(F1, {
        trustedInternalEntryPoints: [
          { category: 'migration', detector: 'gateforge.pack-sqlalchemy' },
          { category: '' },
        ],
      }),
    ).rejects.toThrow(/trustedInternalEntryPoints/);
  });

  it('R69 unknown category with foreign detector is dropped without rejection', async () => {
    const sigs = await discover(F1, {
      trustedInternalEntryPoints: [{ category: 'migrate', detector: 'other.detector' }],
    });
    expect(internality(sigs)).toHaveLength(0);
  });
});

describe('fixture 2: rule coverage', () => {
  const positives: Array<[string, string, string, string]> = [
    ['sql_insert_rows', 'SqlInsertRow', 'migration', 'migrations/versions/0002_sql_writes.py'],
    ['sql_update_rows', 'SqlUpdateRow', 'migration', 'migrations/versions/0002_sql_writes.py'],
    ['sql_delete_rows', 'SqlDeleteRow', 'migration', 'migrations/versions/0002_sql_writes.py'],
    ['lower_rows', 'LowerRow', 'migration', 'migrations/versions/0002_sql_writes.py'],
    ['quoted_rows', 'QuotedRow', 'migration', 'migrations/versions/0002_sql_writes.py'],
    ['text_insert_rows', 'TextInsertRow', 'maintenance-command', 'scripts/maintenance/text_sql.py'],
    ['text_update_rows', 'TextUpdateRow', 'maintenance-command', 'scripts/maintenance/text_sql.py'],
    ['text_delete_rows', 'TextDeleteRow', 'maintenance-command', 'scripts/maintenance/text_sql.py'],
    ['table_insert_rows', 'TableInsertRow', 'maintenance-command', 'scripts/maintenance/table_attr.py'],
    ['table_update_rows', 'TableUpdateRow', 'maintenance-command', 'scripts/maintenance/table_attr.py'],
    ['table_delete_rows', 'TableDeleteRow', 'maintenance-command', 'scripts/maintenance/table_attr.py'],
    ['bare_rows', 'BareRow', 'maintenance-command', 'scripts/maintenance/table_attr.py'],
    ['table_arg_rows', 'TableAttrRow', 'maintenance-command', 'scripts/maintenance/table_attr.py'],
    ['add_all_rows', 'AddAllRow', 'maintenance-command', 'scripts/maintenance/add_all.py'],
    ['param_rows', 'ParamRow', 'maintenance-command', 'scripts/maintenance/session_receivers.py'],
    ['maker_rows', 'MakerRow', 'maintenance-command', 'scripts/maintenance/session_receivers.py'],
    ['plain_rows', 'PlainRow', 'maintenance-command', 'scripts/maintenance/session_receivers.py'],
    ['orm_session_rows', 'OrmSessionRow', 'maintenance-command', 'scripts/maintenance/session_receivers.py'],
    ['helper_rows', 'HelperRow', 'maintenance-command', 'scripts/maintenance/mod_call.py'],
    ['shared_rows', 'SharedRow', 'worker', 'scripts/maintenance/workers_rules.py'],
    ['worker_call_rows', 'WorkerCallRow', 'worker', 'scripts/maintenance/workers_rules.py'],
    ['cycle_rows', 'CycleRow', 'maintenance-command', 'scripts/maintenance/cycle_rules.py'],
    ['order_rows', 'OrderRow', 'maintenance-command', 'scripts/maintenance/a_entry.py'],
    ['func_update_rows', 'UpdRow', 'maintenance-command', 'scripts/maintenance/func_forms.py'],
    ['func_delete_rows', 'DelRow', 'maintenance-command', 'scripts/maintenance/func_forms.py'],
    ['class_rows', 'ClassRow', 'maintenance-command', 'scripts/maintenance/class_rows.py'],
  ];
  const negatives: Array<[string, string]> = [
    ['ambiguous_rows', 'AmbiguousRow'], ['dynamic_rows', 'DynamicRow'], ['dyn_rows', 'DynRow'],
    ['missing_rows', 'MissingRow'], ['unbound_rows', 'UnboundRow'], ['local_insert_rows', 'LocalRow'],
    ['fake_op_rows', 'FakeOpRow'], ['norev_rows', 'NorevRow'], ['attr_rows', 'AttrRow'],
    ['alias_rows', 'AliasRow'], ['helper_session_rows', 'HelperSessionRow'], ['shadow_rows', 'ShadowRow'],
    ['twice_rows', 'TwiceRow'], ['add_all_neg_rows', 'AddAllNegRow'], ['text_select_rows', 'TextSelectRow'],
    ['helper_server_rows', 'HelperServerRow'], ['classdup_rows', 'ClassDup'], ['nested_main_rows', 'NestedMainRow'],
    ['decorated_rows', 'DecoRow'], ['serve_rows', 'ServeRow'], ['serve_forever_rows', 'ServeForeverRow'],
    ['bare_run_rows', 'BareRunRow'], ['downgrade_rows', 'DowngradeRow'], ['nonstring_rows', 'NonStrRow'],
    ['nested_rev_rows', 'NestedRevRow'], ['local_shared_rows', 'LocalSharedRow'], ['foreign_shared_rows', 'ForeignSharedRow'],
    ['fake_update_rows', 'UpdFakeRow'], ['fake_delete_rows', 'DelFakeRow'], ['fake_exec_rows', 'FakeExecRow'],
    ['local_exec_rows', 'LocalExecRow'], ['fake_text_rows', 'FakeTextRow'], ['local_text_rows', 'LocalTextRow'],
    ['foreign_session_rows', 'ForeignSessionRow'], ['foreign_orm_session_rows', 'ForeignOrmSessionRow'],
  ];

  let rules: Sig[] = [];
  it('loads fixture 2 with all bindings', async () => {
    rules = await discover(F2, { trustedInternalEntryPoints: ALL });
    expect(Array.isArray(rules)).toBe(true);
  });

  for (const [table, cls, assertion, file] of positives) {
    it(`positive ${table} (${assertion}) at ${file}`, () => {
      const found = hits(rules, table, cls);
      expect(found).toHaveLength(1);
      expect(found[0]?.assertion).toBe(assertion);
      expect(JSON.stringify(found[0]?.location)).toContain(file);
    });
  }

  for (const [table, cls] of negatives) {
    it(`negative ${table} has no signal`, () => {
      expect(hits(rules, table, cls)).toHaveLength(0);
    });
  }
});

describe('argv: internal entry categories and the root', () => {
  const PY = ['python3', '-m', 'gateforge_sqlalchemy_detector'];
  const SQL: Array<[string, string]> = [['sql_insert_rows', 'SqlInsertRow'], ['sql_update_rows', 'SqlUpdateRow'], ['sql_delete_rows', 'SqlDeleteRow']];
  const PY_DIR = join(HERE, '..', 'python');

  it('R23 flag before the root selects the migration category by name', async () => {
    const sigs = await discover(F2, undefined, [...PY, '--internal-entry-categories=migration', F2]);
    for (const [table, cls] of SQL) {
      expect(hits(sigs, table, cls).length).toBeGreaterThan(0);
    }
  });

  it('R24 the root alone (no flag) yields no internality signal', async () => {
    const sigs = await discover(F2, undefined, [...PY, F2]);
    expect(internality(sigs)).toHaveLength(0);
  });

  it('R25 an unknown category exits non-zero with the exact stderr line', () => {
    const run = spawnSync('python3', ['-m', 'gateforge_sqlalchemy_detector', '--internal-entry-categories=bogus', F2], {
      cwd: PY_DIR,
      input: '',
      // The candidate tree seals gitignored bytes too: a bytecode cache written here would change it mid-run.
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr.split('\n')).toContain('unknown internal entry category: bogus');
  });

  it('R51 a flag after the root gives the same internality signals as a flag before it', async () => {
    const before = await discover(F2, undefined, [...PY, '--internal-entry-categories=migration', F2]);
    const after = await discover(F2, undefined, [...PY, F2, '--internal-entry-categories=migration']);
    expect(internality(before).length).toBeGreaterThan(0);
    expect(internality(after).map((s) => JSON.stringify(s)).toSorted()).toEqual(
      internality(before).map((s) => JSON.stringify(s)).toSorted(),
    );
  });
});

describe('golden output', () => {
  it('R54 no-flag output is byte-identical to the v0.20.1 golden file', async () => {
    const rules = join(HERE, 'fixtures', 'reachability-rules');
    const previous = process.cwd();
    process.chdir(rules);
    try {
      const result = await createSqlalchemyDetector().discover(filesUnder(rules));
      const golden = readFileSync(join(HERE, 'fixtures', 'reachability-rules.golden.json'), 'utf8');
      expect(`${JSON.stringify(result, null, 2)}\n`).toBe(golden);
    } finally {
      process.chdir(previous);
    }
  });
});

describe('version pin', () => {
  it('R55 pack VERSION stays 0.2.0', () => {
    const src = readFileSync(join(HERE, '..', 'python', 'gateforge_sqlalchemy_detector', '__init__.py'), 'utf8');
    expect(src).toMatch(/VERSION\s*=\s*["']0\.2\.0["']/);
  });
});

describe('fixture 3: shadowed sqlalchemy names are not the import', () => {
  const F3 = join(HERE, 'fixtures', 'reachability-shadow');

  it('R77 a parameter named insert shadows the import: no signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_param_rows', 'ShadowParamRow')).toHaveLength(0);
  });

  it('R78 a module-level rebinding of insert overrides the import: no signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_def_rows', 'ShadowDefRow')).toHaveLength(0);
  });

  it('R79 a local def named insert shadows the import: no signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_local_rows', 'ShadowLocalRow')).toHaveLength(0);
  });

  it('R80 control: the unshadowed import still gives the migration signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    const found = hits(sigs, 'shadow_real_rows', 'ShadowRealRow');
    expect(found).toHaveLength(1);
    expect(found[0]?.assertion).toBe('migration');
  });
});

describe('literal sql and celery names', () => {
  const F3 = join(HERE, 'fixtures', 'reachability-shadow');

  it('R81 a quoted name with a space is its own table, not the word before it: no signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'route', 'Route')).toHaveLength(0);
  });

  it('R82 control: UPDATE ONLY names the table after ONLY: migration signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    const found = hits(sigs, 'only_rows', 'OnlyRow');
    expect(found).toHaveLength(1);
    expect(found[0]?.assertion).toBe('migration');
  });

  it('R83 a local class Celery is not celery.Celery: its @app.task gives no worker signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_task_rows', 'ShadowTaskRow')).toHaveLength(0);
  });

  it('R84 control: from celery import Celery makes @app.task a worker signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    const found = hits(sigs, 'shadow_real_task_rows', 'ShadowRealTaskRow');
    expect(found).toHaveLength(1);
    expect(found[0]?.assertion).toBe('worker');
  });
});

describe('session and table names are scope-checked', () => {
  const F3 = join(HERE, 'fixtures', 'reachability-shadow');

  it('R85 a parameter named Session is not the sqlalchemy Session', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_param_session_rows', 'ShadowParamSessionRow')).toHaveLength(0);
  });

  it('R86 a local Session assignment is not the sqlalchemy Session', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_local_session_rows', 'ShadowLocalSessionRow')).toHaveLength(0);
  });

  it('R87 a parameter named sessionmaker is not the sqlalchemy sessionmaker', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_sessionmaker_rows', 'ShadowSessionmakerRow')).toHaveLength(0);
  });

  it('R88 a parameter named table is not the sqlalchemy table', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_literal_rows', 'ShadowLiteralRow')).toHaveLength(0);
  });

  it('R89 a module-level Session rebinding is not the sqlalchemy Session', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_module_session_rows', 'ShadowModuleSessionRow')).toHaveLength(0);
  });

  it('R90 control: the real sqlalchemy.orm Session still makes a write signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_real_session_rows', 'ShadowRealSessionRow')).toHaveLength(1);
  });

  it('R91 control: the real sqlalchemy table still makes a literal write signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_real_literal_rows', 'ShadowRealLiteralRow')).toHaveLength(1);
  });

  it('R92 control: the real sqlalchemy.orm sessionmaker still makes a write signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'shadow_real_sessionmaker_rows', 'ShadowRealSessionmakerRow')).toHaveLength(1);
  });
});

describe('local table bindings', () => {
  const F3 = join(HERE, 'fixtures', 'reachability-shadow');

  it('R93 bulk_insert of a name bound once to table("name") is a migration write', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    const found = hits(sigs, 'local_table_rows', 'LocalTableRow');
    expect(found).toHaveLength(1);
    expect(found[0]?.assertion).toBe('migration');
    expect(JSON.stringify(found[0]?.location)).toContain('migrations/versions/0003_local_table.py');
  });

  it('R94 a name bound twice to table("name") is not resolved: no signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'twice_table_rows', 'TwiceTableRow')).toHaveLength(0);
  });

  it('R95 a local rebinding of an imported model name decides, not the import: no signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'local_shadow_rows', 'LocalShadowRow')).toHaveLength(0);
  });
});

describe('DBAPI cursor literal writes', () => {
  const F3 = join(HERE, 'fixtures', 'reachability-shadow');

  it('R96 a literal write on a `with X.cursor() as cur` cursor is a maintenance-command write', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    const found = hits(sigs, 'cursor_with_rows', 'CursorWithRow');
    expect(found).toHaveLength(1);
    expect(found[0]?.assertion).toBe('maintenance-command');
    expect(JSON.stringify(found[0]?.location)).toContain('cursor_writes.py');
  });

  it('R97 a literal write on a `cur = X.cursor()` cursor is a maintenance-command write', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    const found = hits(sigs, 'cursor_assign_rows', 'CursorAssignRow');
    expect(found).toHaveLength(1);
    expect(found[0]?.assertion).toBe('maintenance-command');
    expect(JSON.stringify(found[0]?.location)).toContain('cursor_writes.py');
  });

  it('R98 a cursor passed in as a parameter is not a known cursor: no signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'cursor_param_rows', 'CursorParamRow')).toHaveLength(0);
  });

  it('R99 execute on a receiver that is not a cursor binding: no signal', async () => {
    const sigs = await discover(F3, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'cursor_conn_rows', 'CursorConnRow')).toHaveLength(0);
  });
});

describe('decorator-factory wrapper edges', () => {
  const F4 = join(HERE, 'fixtures', 'reachability-decorators');

  it('R100 a write in the wrapper of a @factory(...) decorator is a worker write', async () => {
    const sigs = await discover(F4, { trustedInternalEntryPoints: ALL });
    const found = hits(sigs, 'job_locks', 'JobLock');
    expect(found).toHaveLength(1);
    expect(found[0]?.assertion).toBe('worker');
    expect(JSON.stringify(found[0]?.location)).toContain('tasks.py');
  });

  it('R101 a write in the wrapper of a bare @decorator is a worker write', async () => {
    const sigs = await discover(F4, { trustedInternalEntryPoints: ALL });
    const found = hits(sigs, 'audit_marks', 'AuditMark');
    expect(found).toHaveLength(1);
    expect(found[0]?.assertion).toBe('worker');
    expect(JSON.stringify(found[0]?.location)).toContain('tasks.py');
  });

  it('R102 a factory that returns functools.partial is not followed: no signal', async () => {
    const sigs = await discover(F4, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'partial_rows', 'PartialRow')).toHaveLength(0);
  });

  it('R103 a decorator with two returns is not followed: no signal', async () => {
    const sigs = await discover(F4, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'branch_rows', 'BranchRow')).toHaveLength(0);
  });

  it('R104 a decorator that returns its argument, not the wrapper, is not followed: no signal', async () => {
    const sigs = await discover(F4, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'unreturned_rows', 'UnreturnedRow')).toHaveLength(0);
  });

  it('R105 a class decorator (__call__) is not followed: no signal', async () => {
    const sigs = await discover(F4, { trustedInternalEntryPoints: ALL });
    expect(hits(sigs, 'class_rows', 'ClassRow')).toHaveLength(0);
  });
});

describe('unreferenced tables', () => {
  const F5 = join(HERE, 'fixtures', 'reachability-unreferenced');
  const GRANT = { trustedInternalEntryPoints: [{ category: 'unreferenced', detector: 'gateforge.pack-sqlalchemy' }] };
  // Every input file, not only `.py`: a non-Python input can name a table too.
  const run = (root = F5) => discover(root, GRANT, undefined, filesUnder(root, ''));
  const modelsLine = (start: string) =>
    readFileSync(join(F5, 'models.py'), 'utf8').split('\n').findIndex((l) => l.startsWith(start)) + 1;
  // The fixture plus extra modules, built outside the repo.
  const runWithFiles = async (files: Record<string, string>) => {
    const copy = mkdtempSync(join(tmpdir(), 'gf-unreferenced-'));
    try {
      cpSync(F5, copy, { recursive: true });
      for (const [rel, source] of Object.entries(files)) writeFileSync(join(copy, rel), source);
      return await run(copy);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  };
  const runWith = (rel: string, source: string) => runWithFiles({ [rel]: source });

  it('R106 orphan_ledger and loose_rows are unreferenced at their definitions', async () => {
    const sigs = await run();
    const ledger = hits(sigs, 'orphan_ledger', 'OrphanLedger');
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.assertion).toBe('unreferenced');
    expect(ledger[0]?.basis).toBe('code-positive');
    expect(ledger[0]?.target).not.toHaveProperty('resourceName');
    expect(ledger[0]?.location).toMatchObject({ file: 'models.py', line: modelsLine('class OrphanLedger(') });
    const loose = hits(sigs, 'loose_rows');
    expect(loose).toHaveLength(1);
    expect(loose[0]?.assertion).toBe('unreferenced');
    expect(loose[0]?.location).toMatchObject({ file: 'models.py', line: modelsLine('loose_rows = Table(') });
  });

  it('R107 a model a serving module names is referenced: no signal', async () => {
    expect(hits(await run(), 'used_things', 'UsedThing')).toHaveLength(0);
  });

  it('R108 a table a serving module names in a string is referenced: no signal', async () => {
    expect(hits(await run(), 'named_in_text', 'NamedInText')).toHaveLength(0);
  });

  it('R109 a table a non-Python input names is referenced: no signal', async () => {
    expect(hits(await run(), 'js_named', 'JsNamed')).toHaveLength(0);
    // Control: the JavaScript file is the only reference.
    expect(hits(await discover(F5, GRANT), 'js_named', 'JsNamed')).toHaveLength(1);
  });

  it('R110 a table only a standalone script names is referenced: no signal', async () => {
    expect(hits(await run(), 'script_only', 'ScriptOnly')).toHaveLength(0);
  });

  it('R111 a script is serving code: no signal', async () => {
    expect(hits(await run(), 'imported_script_only', 'ImportedScriptOnly')).toHaveLength(0);
  });

  it('R112 a computed INSERT target in a serving module voids every unreferenced signal', async () => {
    const sigs = await runWith(
      'app/loader.py',
      'def load(cur, name):\n    cur.execute(f"INSERT INTO {name} (a) VALUES (1)")\n',
    );
    expect(unreferenced(sigs)).toHaveLength(0);
  });

  it('R113 without the unreferenced grant the output equals the no-grant output', async () => {
    const files = filesUnder(F5, '');
    const none = await discover(F5, undefined, undefined, files);
    const others = await discover(F5, { trustedInternalEntryPoints: ALL }, undefined, files);
    expect(internality(others)).toHaveLength(0);
    expect(JSON.stringify(others)).toBe(JSON.stringify(none));
  });

  it('R114 the flag accepts unreferenced and still rejects an unknown name beside it', async () => {
    const flag = '--internal-entry-categories=unreferenced';
    const sigs = await discover(F5, undefined, ['python3', '-m', 'gateforge_sqlalchemy_detector', flag, F5]);
    expect(unreferenced(sigs).length).toBeGreaterThan(0);
    const bogus = spawnSync('python3', ['-m', 'gateforge_sqlalchemy_detector', `${flag},bogus`, F5], {
      cwd: join(HERE, '..', 'python'),
      input: '',
      // See R25: no bytecode cache may be written into the sealed tree.
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(bogus.status).not.toBe(0);
    expect(bogus.stderr.split('\n')).toContain('unknown internal entry category: bogus');
  });

  it('R115 the unreferenced grant is accepted for this detector only', async () => {
    const sigs = await run();
    expect(unreferenced(sigs)).toHaveLength(2);
    expect(internality(sigs)).toHaveLength(2);
    const foreign = await discover(
      F5,
      { trustedInternalEntryPoints: [{ category: 'unreferenced', detector: 'other.detector' }] },
      undefined,
      filesUnder(F5, ''),
    );
    expect(internality(foreign)).toHaveLength(0);
  });

  it('R116 a revision-marked module with no alembic import is serving code: the model it uses gets no signal', async () => {
    const sigs = await runWith(
      'migrations/0002_probe.py',
      [
        'from models import OrphanLedger',
        '',
        'revision = "x"',
        'down_revision = "0001"',
        '',
        '',
        'def upgrade(session):',
        '    session.add(OrphanLedger())',
        '',
      ].join('\n'),
    );
    expect(hits(sigs, 'orphan_ledger', 'OrphanLedger')).toHaveLength(0);
    // Control: the run is not void, only the one table is named.
    expect(hits(sigs, 'loose_rows')).toHaveLength(1);
  });

  it('R117 a computed INSERT target in a standalone script voids every unreferenced signal', async () => {
    const sigs = await runWith(
      'scripts/loader.py',
      [
        'import sys',
        '',
        '',
        'def load(cur, name):',
        '    cur.execute(f"INSERT INTO {name} (id) VALUES (1)")',
        '',
        '',
        'if __name__ == "__main__":',
        '    load(None, sys.argv[1])',
        '',
      ].join('\n'),
    );
    expect(unreferenced(sigs)).toHaveLength(0);
  });

  it('R118 a foreign Table does not void: rich.table is not SQLAlchemy', async () => {
    const sigs = await runWith(
      'app/report.py',
      [
        'from rich.table import Table',
        'import rich.table as rt',
        '',
        '',
        'def render(cols):',
        '    first = Table(*cols)',
        '    second = rt.Table(*cols)',
        '    return first, second',
        '',
      ].join('\n'),
    );
    expect(hits(sigs, 'orphan_ledger', 'OrphanLedger')).toHaveLength(1);
    expect(hits(sigs, 'loose_rows')).toHaveLength(1);
  });

  it('R119 every SQLAlchemy-bound Table form voids every unreferenced signal', async () => {
    const forms: [string, string][] = [
      ['from sqlalchemy import Table as T', 'T(name, md)'],
      ['import sqlalchemy as sa', 'sa.Table(name, md)'],
      ['from sqlalchemy.sql import table', 'table(name)'],
      ['from sqlalchemy import sql', 'sql.table(name)'],
      ['from sqlmodel import Table', 'Table(name, md)'],
    ];
    // Sequential: discover() changes the working directory, so the temp copies cannot overlap.
    const runs = await forms.reduce<Promise<{ form: string; sigs: Sig[] }[]>>(
      async (done, [imp, call]) => [
        ...(await done),
        {
          form: `${imp} / ${call}`,
          sigs: await runWith('app/loader.py', [imp, '', '', 'def load(name, md):', `    return ${call}`, ''].join('\n')),
        },
      ],
      Promise.resolve([]),
    );
    for (const { form, sigs } of runs) expect(unreferenced(sigs), form).toHaveLength(0);
  });

  it('R120 unknown provenance still voids every unreferenced signal', async () => {
    const cases: [string, Record<string, string>][] = [
      [
        'db.Table on a non-import',
        { 'app/loader.py': ['def load(name, md):', '    db = make_db()', '    return db.Table(name, md)', ''].join('\n') },
      ],
      [
        'a relative import',
        { 'app/loader.py': ['from .shapes import Table', '', '', 'def load(name):', '    return Table(name)', ''].join('\n') },
      ],
      [
        'a scanned module',
        {
          'app/loader.py': ['from app.service import Table', '', '', 'def load(name):', '    return Table(name)', ''].join('\n'),
          'app/service.py': 'Table = object\n',
        },
      ],
      [
        'a parameter named Table',
        {
          'app/loader.py': ['from rich.table import Table', '', '', 'def load(Table, name):', '    return Table(name)', ''].join('\n'),
        },
      ],
    ];
    // Sequential: discover() changes the working directory, so the temp copies cannot overlap.
    const runs = await cases.reduce<Promise<{ label: string; sigs: Sig[] }[]>>(
      async (done, [label, files]) => [...(await done), { label, sigs: await runWithFiles(files) }],
      Promise.resolve([]),
    );
    for (const { label, sigs } of runs) expect(unreferenced(sigs), label).toHaveLength(0);
  });

  it('R121 each construct kind voids once per table nothing names, and names its line', async () => {
    const body = [
      'import sqlalchemy as sa',
      'from app import service',
      '',
      '',
      'def run(cur, name, md, attr):',
      '    cur.execute(f"INSERT INTO {name} (a) VALUES (1)")',
      '    tables = Base.metadata.sorted_tables',
      '    made = sa.Table(name, md)',
      '    value = getattr(service, attr)',
      '    return tables, made, value',
      '',
    ].join('\n');
    // The fixture's app/service.py stays: it names the tables checked as referenced below.
    const sigs = await runWithFiles({ 'app/dyn.py': body });
    expect(unreferenced(sigs)).toHaveLength(0);
    const expected = [
      { line: 6, construct: 'computed-write' },
      { line: 7, construct: 'registry-walk' },
      { line: 8, construct: 'computed-table' },
      { line: 9, construct: 'module-getattr' },
    ];
    for (const hit of [hits(sigs, 'orphan_ledger', 'OrphanLedger'), hits(sigs, 'loose_rows')]) {
      // The scan orders signals canonically (by construct), not by line: compare in line order.
      const inLineOrder = hit.toSorted((a, b) => (a.location as { line: number }).line - (b.location as { line: number }).line);
      expect(inLineOrder.map((s) => s.location)).toMatchObject(expected.map(({ line }) => ({ file: 'app/dyn.py', line })));
      expect(inLineOrder.map((s) => s.assertion)).toEqual(expected.map(({ construct }) => ({ voidCategory: 'unreferenced', construct })));
      expect(inLineOrder.map((s) => s.basis)).toEqual(expected.map(() => 'code-negative-closed-world'));
    }
    const named: [string, string][] = [
      ['used_things', 'UsedThing'],
      ['named_in_text', 'NamedInText'],
      ['script_only', 'ScriptOnly'],
      ['imported_script_only', 'ImportedScriptOnly'],
      ['js_named', 'JsNamed'],
    ];
    for (const [table, cls] of named) expect(hits(sigs, table, cls), table).toHaveLength(0);
  });
});

describe('scale and lookup parity', () => {
  it('scales linearly across hundreds of modules and large migration bodies', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gf-sqlalchemy-scale-'));
    try {
      for (const dir of ['models', 'services', 'migrations/versions']) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      for (let i = 0; i < 20; i += 1) {
        const suffix = String(i).padStart(3, '0');
        writeFileSync(join(root, `models/m_${suffix}.py`), [
          'from sqlalchemy import Column, Integer',
          'from sqlalchemy.orm import declarative_base',
          'Base = declarative_base()',
          `class Model${suffix}(Base):`,
          `    __tablename__ = "scale_rows_${suffix}"`,
          '    id = Column(Integer, primary_key=True)',
          '',
        ].join('\n'));
        writeFileSync(join(root, `services/h_${suffix}.py`), [
          'from sqlalchemy.orm import Session',
          `from models.m_${suffix} import Model${suffix}`,
          'def write_row():',
          '    session = Session()',
          `    session.add(Model${suffix}(id=1))`,
          '',
        ].join('\n'));
        const writes = Array.from({ length: 250 }, (_, n) => [
          `    session.add(Model${suffix}(id=${n}))`,
          `    sa.insert(Model${suffix}).values(id=${n})`,
          `    op.execute("INSERT INTO scale_rows_${suffix} (id) VALUES (${n})")`,
          '    write_row()',
          `    session.execute(sa.update(Model${suffix}).values(id=${n}))`,
        ][n % 5]).join('\n');
        writeFileSync(join(root, `migrations/versions/${String(i + 1).padStart(4, '0')}_rev.py`), [
          'from alembic import op',
          'import sqlalchemy as sa',
          'from sqlalchemy.orm import Session',
          `from models.m_${suffix} import Model${suffix}`,
          `from services.h_${suffix} import write_row`,
          `revision = "${i + 1}"`,
          `down_revision = ${i === 0 ? 'None' : `"${i}"`}`,
          'def upgrade():',
          '    session = Session()',
          writes,
          '',
        ].join('\n'));
      }
      for (let i = 0; i < 340; i += 1) {
        writeFileSync(join(root, `services/f_${String(i).padStart(3, '0')}.py`), `VALUE = ${i}\n`);
      }
      const paths = filesUnder(root);
      const start = performance.now();
      const sigs = await discover(root, { trustedInternalEntryPoints: ALL }, undefined, paths);
      const elapsed = performance.now() - start;
      expect(internality(sigs)).toHaveLength(20);
      for (let i = 0; i < 20; i += 1) {
        const suffix = String(i).padStart(3, '0');
        const found = hits(sigs, `scale_rows_${suffix}`, `Model${suffix}`);
        expect(found).toHaveLength(1);
        expect(found[0]).toMatchObject({
          assertion: 'migration',
          basis: 'code-positive',
          location: { file: `migrations/versions/${String(i + 1).padStart(4, '0')}_rev.py`, line: 8 },
        });
      }
      expect(elapsed, 'SQLAlchemy discover elapsed ms').toBeLessThan(3_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves module suffix ambiguity and scope binding edge cases', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gf-sqlalchemy-parity-'));
    try {
      for (const dir of ['pkg_a', 'pkg_b', 'migrations/versions']) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      writeFileSync(join(root, '__init__.py'), '');
      const tables = [
        ['AmbiguousA', 'ambiguous_a_rows'],
        ['AmbiguousB', 'ambiguous_b_rows'],
        ['UniqueRow', 'unique_rows'],
        ['AnnotatedRow', 'annotated_rows'],
        ['CursorRow', 'cursor_rows'],
        ['ReboundRow', 'rebound_rows'],
        ['ControlRow', 'control_rows'],
      ];
      writeFileSync(join(root, 'models.py'), [
        'from sqlalchemy import Column, Integer',
        'from sqlalchemy.orm import declarative_base',
        'Base = declarative_base()',
        ...tables.flatMap(([cls, table]) => [
          `class ${cls}(Base):`,
          `    __tablename__ = "${table}"`,
          '    id = Column(Integer, primary_key=True)',
        ]),
        '',
      ].join('\n'));
      for (const [file, table, fn] of [
        ['pkg_a/shared.py', 'ambiguous_a_rows', 'write_shared'],
        ['pkg_b/shared.py', 'ambiguous_b_rows', 'write_shared'],
        ['pkg_a/unique_mod.py', 'unique_rows', 'write_unique'],
      ]) {
        writeFileSync(join(root, file!), [
          'from alembic import op',
          `def ${fn}():`,
          `    op.execute("INSERT INTO ${table} (id) VALUES (1)")`,
          '',
        ].join('\n'));
      }
      writeFileSync(join(root, 'migrations/versions/0001_edges.py'), [
        'from alembic import op',
        'from sqlalchemy.orm import Session',
        'from models import AnnotatedRow, ControlRow',
        'from shared import write_shared',
        'from unique_mod import write_unique',
        'revision = "edges"',
        'down_revision = None',
        'def upgrade(conn):',
        '    write_shared()',
        '    write_unique()',
        '    session: Session',
        '    session = Session()',
        '    session.add(AnnotatedRow())',
        '    good_session = Session()',
        '    good_session.add(ControlRow())',
        '    with conn.cursor() as cur:',
        '        cur.execute("INSERT INTO cursor_rows (id) VALUES (1)")',
        '    with conn.cursor() as rebound_cur:',
        '        rebound_cur = conn.cursor()',
        '        rebound_cur.execute("INSERT INTO rebound_rows (id) VALUES (1)")',
        '',
      ].join('\n'));
      const sigs = await discover(root, { trustedInternalEntryPoints: ALL });
      expect(internality(sigs)).toHaveLength(3);
      for (const [table, cls] of [
        ['unique_rows', 'UniqueRow'], ['cursor_rows', 'CursorRow'], ['control_rows', 'ControlRow'],
      ]) {
        const found = hits(sigs, table!, cls);
        expect(found).toHaveLength(1);
        expect(found[0]).toMatchObject({
          assertion: 'migration',
          basis: 'code-positive',
          location: { file: 'migrations/versions/0001_edges.py', line: 8 },
        });
      }
      for (const [table, cls] of [
        ['ambiguous_a_rows', 'AmbiguousA'], ['ambiguous_b_rows', 'AmbiguousB'],
        ['annotated_rows', 'AnnotatedRow'], ['rebound_rows', 'ReboundRow'],
      ]) {
        expect(hits(sigs, table!, cls), table).toHaveLength(0);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
