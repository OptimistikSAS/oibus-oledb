import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BINARY_NAME = 'OIBusOleDbWindows.exe';
const BINARY_ENV_OVERRIDE = 'OIBUS_OLEDB_WINDOWS_BINARY';
const EXTRACT_DIR_ENV = 'OIBUS_OLEDB_EXTRACT_DIR';
// Kept in the error raised when the helper exits unexpectedly (the .NET runtime reports crashes there)
const MAX_STDERR_LENGTH = 4096;
/** Longest line read from the helper, in bytes. It answers with an error rather than sending one that long. */
const MAX_LINE_LENGTH = 500_000_000;
/** How long the helper may take to close a connection, in ms: past it, what the connection was running is not waited for */
const DISCONNECT_TIMEOUT = 10_000;
/** How long the helper may take to answer past a timeout it applies itself, in ms: it only does when the provider does not return */
const ANSWER_MARGIN = 5_000;
/** Longest delay of a timer, in ms: a longer one would fire at once */
const MAX_TIMER_DELAY = 2_147_483_647;

/**
 * Information on an open connection, from the OLE DB provider, with how it writes identifiers in SQL. The fields a
 * provider does not report are empty: `serverVersion`, and the literals.
 */
export interface OleDbConnectionInfo {
  provider: string;
  dataSource: string;
  database: string;
  serverVersion: string;
  /** The characters quoting an identifier, before and after it: `"` and `"`, `[` and `]`... */
  quotePrefix: string;
  quoteSuffix: string;
  /** The separator of a schema name from a table name: `.` usually */
  schemaSeparator: string;
  /** The separator of a catalog (database) name from a schema or table name */
  catalogSeparator: string;
}

/** A table or a view of the database, as the TABLES schema rowset lists it. `catalog` and `schema` are empty when the provider has none. */
export interface OleDbTable {
  catalog: string;
  schema: string;
  name: string;
  /** `TABLE`, `VIEW`, `SYSTEM TABLE`... */
  type: string;
}

/** A table to read the columns or the primary key of: its name, and its catalog and schema when the provider has them. */
export interface OleDbTableReference {
  catalog?: string;
  schema?: string;
  name: string;
}

/** A column of a table, as the COLUMNS schema rowset lists it. */
export interface OleDbTableColumn {
  name: string;
  /** Position of the column in the table, from 1 */
  ordinal: number;
  /** The name of its OLE DB type, as `System.Data.OleDb.OleDbType` names it (`Integer`, `WChar`, `DBTimeStamp`...), or its code when unknown */
  type: string;
  /** The code of its OLE DB type (`DBTYPE_*`) */
  typeCode: number;
  nullable: boolean;
}

export interface OleDbSchemaOptions {
  /**
   * Time to read the schema rowset, in ms. Not set or 0: no timeout. A provider cannot be cancelled while it reads one:
   * a connection whose schema request timed out is unusable - disconnect it and open a new one.
   */
  timeout?: number;
}

export interface OleDbTablesOptions extends OleDbSchemaOptions {
  /** The catalog (database) to list the tables of - all the catalogs the provider lists when not set */
  catalog?: string;
  /** The schema to list the tables of - all of them when not set */
  schema?: string;
  /** The table types to list (`TABLE_TYPE`): the ones a query can read when not set, see `DEFAULT_TABLE_TYPES` */
  types?: Array<string>;
}

/**
 * The table types `tables()` lists by default: the tables and views of the database, and the names standing for one -
 * synonyms (Oracle), aliases, and linked tables (Access: `LINK`, `PASS-THROUGH`). The system tables and views, and the
 * temporary tables, are left out.
 */
export const DEFAULT_TABLE_TYPES = ['TABLE', 'VIEW', 'SYNONYM', 'ALIAS', 'LINK', 'PASS-THROUGH'];

type OleDbSchemaRowset = 'tables' | 'columns' | 'primaryKeys';

/**
 * The names of the OLE DB types (`DBTYPE_*` codes of oledb.h), as `System.Data.OleDb.OleDbType` names them - plus the
 * date/time types SQL Server providers add (`DBTYPE_DBTIME2`, `DBTYPE_DBTIMESTAMPOFFSET`...).
 */
const OLE_DB_TYPE_NAMES: Record<number, string> = {
  0: 'Empty',
  2: 'SmallInt',
  3: 'Integer',
  4: 'Single',
  5: 'Double',
  6: 'Currency',
  7: 'Date',
  8: 'BSTR',
  9: 'IDispatch',
  10: 'Error',
  11: 'Boolean',
  12: 'Variant',
  13: 'IUnknown',
  14: 'Decimal',
  16: 'TinyInt',
  17: 'UnsignedTinyInt',
  18: 'UnsignedSmallInt',
  19: 'UnsignedInt',
  20: 'BigInt',
  21: 'UnsignedBigInt',
  64: 'Filetime',
  72: 'Guid',
  128: 'Binary',
  129: 'Char',
  130: 'WChar',
  131: 'Numeric',
  132: 'Udt',
  133: 'DBDate',
  134: 'DBTime',
  135: 'DBTimeStamp',
  138: 'PropVariant',
  139: 'VarNumeric',
  141: 'Xml',
  144: 'SqlVariant',
  145: 'DBTime2',
  146: 'DBTimeStampOffset'
};

/** The name of an OLE DB type code (see `OleDbTableColumn.type`). Exported for this package's own tests — not part of the public API. */
export function oleDbTypeName(typeCode: number): string {
  return OLE_DB_TYPE_NAMES[typeCode] ?? String(typeCode);
}

/**
 * Category of the .NET type of a column:
 * - `string`, `number` and `boolean` columns give JSON values of that type (except 64-bit integers and decimals
 *   beyond `Number.MAX_SAFE_INTEGER` and non-finite floating-point numbers, given as strings so that no digit is lost;
 *   other decimals are rounded to the precision of a JavaScript number, about 16 digits);
 * - `datetime` columns give ISO 8601 strings with milliseconds and **without offset** (`2026-01-01T10:00:00.000`): OLE DB
 *   timestamps carry no time zone, interpreting them is the caller's job;
 * - `datetimeoffset` columns give ISO 8601 strings with their offset (`2026-01-01T10:00:00.000+01:00`);
 * - `binary` columns give base64 strings; `other` columns (GUID, time span...) give their invariant-culture string.
 */
export type OleDbColumnType = 'string' | 'number' | 'boolean' | 'datetime' | 'datetimeoffset' | 'binary' | 'other';

export interface OleDbColumn {
  name: string;
  type: OleDbColumnType;
  /** The provider's own name of the column type (`DBTYPE_I4`, `DBTYPE_DBTIMESTAMP`...) */
  dataTypeName: string;
}

export type OleDbValue = string | number | boolean | null;

/** One row, keyed by column name. When several columns share a name, the last one wins. */
export type OleDbRecord = Record<string, OleDbValue>;

export interface OleDbQueryResult {
  columns: Array<OleDbColumn>;
  records: Array<OleDbRecord>;
}

export interface OleDbConnectOptions {
  /** Time to open the connection, in ms. Not set or 0: no timeout. */
  connectionTimeout?: number;
}

export interface OleDbQueryOptions {
  /** Time to run the query and read its result, in ms. Not set or 0: no timeout. */
  timeout?: number;
}

/**
 * `ok` only ever appears on `connect`/`disconnect` responses. `query` and `schema` responses carry no `ok` at all —
 * `error`'s presence is the only failure signal.
 */
interface OleDbResponse {
  requestId?: string;
  ok?: boolean;
  error?: string;
  /** The helper gave up on a call to the provider, which is still running in the process */
  abandoned?: boolean;
  info?: OleDbConnectionInfo;
  columns?: Array<OleDbColumn>;
  rows?: Array<Array<OleDbValue>>;
}

// Only an x64 helper is shipped: Node.js has no 32-bit Windows release since v23, and Windows on ARM (arm64) is
// not supported.
const ARCH_FOLDERS: Partial<Record<NodeJS.Architecture, string>> = {
  x64: 'win-x64'
};

/**
 * Resolves the bundled OIBusOleDbWindows helper binary for the current architecture. Overridable via
 * OIBUS_OLEDB_WINDOWS_BINARY (used to run a custom build during development).
 *
 * When the calling application is itself bundled with `pkg` (or `@yao-pkg/pkg`), `__dirname`-relative paths resolve
 * inside pkg's virtual snapshot filesystem: `fs` reads work there, but `child_process.spawn()` needs a real file. The
 * binary is then extracted first (see `extractFromPkgSnapshotIfNeeded`), into the folder named by OIBUS_OLEDB_EXTRACT_DIR,
 * or else the local application data folder of the Windows account running the process.
 */
export function resolveOleDbBinaryPath(): string {
  const override = process.env[BINARY_ENV_OVERRIDE];
  if (override) {
    return override;
  }
  const archFolder = ARCH_FOLDERS[process.arch];
  if (!archFolder) {
    throw new Error(`Unsupported architecture for the OLE DB Windows helper: ${process.arch}`);
  }
  const bundledPath = path.join(__dirname, '..', 'runtimes', archFolder, BINARY_NAME);
  return extractFromPkgSnapshotIfNeeded(bundledPath, process.env[EXTRACT_DIR_ENV] || defaultExtractDir());
}

/**
 * Where the helper is extracted by default: a folder of the Windows account running the process, that other users cannot
 * write to.
 */
function defaultExtractDir(): string {
  return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
}

function sha256(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** Whether the file exists with exactly this SHA-256 */
function hasHash(filePath: string, hash: string): boolean {
  try {
    return sha256(fs.readFileSync(filePath)) === hash;
  } catch {
    return false;
  }
}

/**
 * Removes whatever is next to the extracted helper, except the copy another process may be writing: the helper
 * runs from a folder holding nothing else. Throws when something cannot be removed.
 */
function removeForeignFiles(extractedPath: string): void {
  const folder = path.dirname(extractedPath);
  const name = path.basename(extractedPath).toLowerCase();
  for (const entry of fs.readdirSync(folder)) {
    const entryName = entry.toLowerCase();
    if (entryName !== name && !(entryName.startsWith(`${name}.`) && /^\d+\.tmp$/.test(entryName.slice(name.length + 1)))) {
      fs.rmSync(path.join(folder, entry), { recursive: true, force: true });
    }
  }
}

/**
 * Outside of a pkg bundle, returns the bundled path unchanged. Inside one (`process.pkg` is set), copies the binary
 * out of the snapshot to `<extractDir>/oibus-oledb/<content hash>/` and returns that path.
 *
 * The folder is named after the binary's content, so that several applications on the same machine (two OIBus
 * services, for instance) share one extracted copy per helper version: Windows forbids replacing an executable while
 * it runs, so an already extracted copy is reused, and a new version goes to its own folder. A copy is written to a
 * per-process temporary name first and then renamed into place (atomic on the same volume), so that no process ever
 * spawns a partially written file; when another process won the race, its copy is used.
 *
 * An extracted copy is only ever spawned after its SHA-256 was checked against the bundled binary: a copy that was
 * altered in the extraction folder (which may be writable by other users, as a temporary folder can be) is replaced, and
 * when it cannot be replaced (another process runs it), an error is thrown instead of running it. Any other file found
 * next to it is removed.
 *
 * Exported for this package's own tests — not part of the public API.
 */
export function extractFromPkgSnapshotIfNeeded(bundledPath: string, extractDir: string = defaultExtractDir()): string {
  if (!('pkg' in process)) {
    return bundledPath;
  }
  const content = fs.readFileSync(bundledPath);
  const hash = sha256(content);
  const extractedPath = path.join(extractDir, 'oibus-oledb', hash.slice(0, 16), path.basename(bundledPath));
  if (hasHash(extractedPath, hash)) {
    removeForeignFiles(extractedPath);
    return extractedPath;
  }
  fs.mkdirSync(path.dirname(extractedPath), { recursive: true });
  const tempPath = `${extractedPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, content);
  try {
    fs.renameSync(tempPath, extractedPath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    // Another process extracted (and may already run) the same binary in the meantime: its copy is used, once checked
    if (!fs.existsSync(extractedPath)) {
      throw error;
    }
  }
  if (!hasHash(extractedPath, hash)) {
    throw new Error(`The extracted OLE DB helper ${extractedPath} does not match the bundled one (SHA-256 mismatch): it was not run`);
  }
  removeForeignFiles(extractedPath);
  return extractedPath;
}

/** Splits the output of the helper into lines. `node:readline` throws, where nothing can catch it, on a line too long for a string. */
class LineSplitter {
  private chunks: Array<Buffer> = [];
  private length = 0;

  /** The lines this chunk completes. Throws when a line is longer than `MAX_LINE_LENGTH`. */
  push(chunk: Buffer): Array<string> {
    const lines: Array<string> = [];
    let start = 0;
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
      this.append(chunk.subarray(start, end));
      lines.push(Buffer.concat(this.chunks, this.length).toString('utf8'));
      this.chunks = [];
      this.length = 0;
      start = end + 1;
    }
    this.append(chunk.subarray(start));
    return lines;
  }

  private append(chunk: Buffer): void {
    this.length += chunk.length;
    if (this.length > MAX_LINE_LENGTH) {
      throw new Error(`line longer than ${MAX_LINE_LENGTH} bytes`);
    }
    this.chunks.push(chunk);
  }
}

/** How long the helper may take to answer a command before its connection is given up, and the error it then fails with */
export interface AnswerLimit {
  delay: number;
  message: string;
  /** Also counts the time the command waits for the previous ones of its connection, instead of starting once they are done */
  immediate?: boolean;
}

interface PendingRequest {
  id: string;
  limit?: AnswerLimit;
  timer?: NodeJS.Timeout;
  resolve: (response: OleDbResponse) => void;
  reject: (error: Error) => void;
}

/**
 * Manages exactly one OIBusOleDbWindows child process and multiplexes any number of concurrent logical connections
 * over it via a per-connection `id` and a per-request `requestId` for response correlation — responses can arrive out
 * of order across connections. `spawnFn` is injectable so tests can supply a fake child process.
 *
 * A call that does not return cannot be interrupted: it ends with the process running it. Its connection is then given
 * up, and the bridge retired: new connections use another process, and this one is stopped once its other connections,
 * which still work, are closed (see `acquireBridge()` and `releaseBridge()`).
 */
export class OleDbBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly abandonedIds = new Set<string>();
  private nextRequestId = 1;
  private stderr = '';

  /** Without `binaryPath`, the bundled helper is resolved, and its extracted copy checked, each time a process starts */
  constructor(
    private readonly binaryPath?: string,
    private readonly spawnFn: typeof spawn = spawn
  ) {}

  /** Number of connections using this bridge */
  references = 0;
  /** Whether a call that nothing can end is still running in the process: no new connection may use it */
  retired = false;

  get isRunning(): boolean {
    return this.child !== null;
  }

  /** Sends a command of the connection `command.id`. Past its limit, if any, the connection is given up (see `abandon()`). */
  send(command: Record<string, unknown>, limit?: AnswerLimit): Promise<OleDbResponse> {
    const id = String(command.id);
    if (this.abandonedIds.has(id)) {
      return Promise.reject(new Error('Not connected'));
    }
    this.ensureStarted();
    const child = this.child!;
    const requestId = String(this.nextRequestId++);
    return new Promise<OleDbResponse>((resolve, reject) => {
      const line = JSON.stringify({ ...command, requestId });
      const request: PendingRequest = { id, limit, resolve, reject };
      this.pending.set(requestId, request);
      if (limit?.immediate) {
        this.startTimer(request);
      } else {
        this.startNextTimer(id);
      }
      child.stdin.write(`${line}\n`);
    });
  }

  stop(): void {
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
    this.failAll(new Error('OLE DB helper process was stopped'));
  }

  /** The helper runs the commands of a connection one after the other: the time of a command starts once it is the first one left */
  private startNextTimer(id: string): void {
    for (const request of this.pending.values()) {
      if (request.id === id) {
        this.startTimer(request);
        return;
      }
    }
  }

  private startTimer(request: PendingRequest): void {
    const { id, limit } = request;
    if (limit && !request.timer) {
      request.timer = setTimeout(() => this.abandon(id, new Error(limit.message)), Math.min(limit.delay, MAX_TIMER_DELAY));
    }
  }

  /** Gives up a connection whose command does not return: fails its pending requests, and retires the bridge */
  private abandon(id: string, error: Error): void {
    this.retired = true;
    this.abandonedIds.add(id);
    // Closes the connection should the command end after all. Sent without `requestId`: nothing waits for the answer.
    this.child?.stdin.write(`${JSON.stringify({ command: 'disconnect', id })}\n`);
    for (const [requestId, request] of this.pending) {
      if (request.id === id) {
        this.pending.delete(requestId);
        clearTimeout(request.timer);
        request.reject(error);
      }
    }
  }

  private ensureStarted(): void {
    if (this.child) {
      return;
    }
    this.stderr = '';
    const child = this.spawnFn(this.binaryPath ?? resolveOleDbBinaryPath(), [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;

    const splitter = new LineSplitter();
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) {
        return;
      }
      let lines: Array<string>;
      try {
        lines = splitter.push(chunk);
      } catch (error) {
        // Nothing tells the end of this answer from the next one: the process is replaced
        this.child = null;
        child.kill();
        this.failAll(new Error(`OLE DB helper sent an answer that cannot be read: ${(error as Error).message}`));
        return;
      }
      for (const line of lines) {
        this.handleLine(line);
      }
    });
    // Without a listener, an error of these streams (writing to a helper that just exited, for instance) would crash the
    // whole application. The helper can't be used any more: its exit, handled below, fails the pending requests.
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream.on('error', () => child.kill());
    }
    // Always consumed, so that the helper never blocks on a full stderr pipe
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-MAX_STDERR_LENGTH);
    });
    // Events of a process already stopped (and maybe replaced by a new one) are ignored: stop() already failed its
    // pending requests, and the ones pending now belong to the new process.
    child.on('error', error => {
      if (this.child !== child) {
        return;
      }
      // The process did not start, or cannot be used any more: the next command starts another one
      this.child = null;
      this.failAll(error);
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) {
        return;
      }
      this.child = null;
      const details = this.stderr.trim();
      this.failAll(new Error(`OLE DB helper exited unexpectedly (code ${code}, signal ${signal})${details ? `: ${details}` : ''}`));
    });
  }

  private handleLine(line: string): void {
    let response: OleDbResponse;
    try {
      response = JSON.parse(line) as OleDbResponse;
    } catch {
      return;
    }
    const requestId = response.requestId;
    if (!requestId) {
      return;
    }
    if (response.abandoned) {
      this.retired = true;
    }
    const pending = this.pending.get(requestId);
    if (!pending) {
      return;
    }
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    this.startNextTimer(pending.id);
    pending.resolve(response);
  }

  private failAll(error: Error): void {
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const request of pending) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  }
}

let sharedBridge: OleDbBridge | null = null;
let bridgeFactory: () => OleDbBridge = () => new OleDbBridge();

function acquireBridge(): OleDbBridge {
  if (!sharedBridge || sharedBridge.retired) {
    sharedBridge = bridgeFactory();
  }
  sharedBridge.references++;
  return sharedBridge;
}

function releaseBridge(bridge: OleDbBridge): void {
  bridge.references--;
  if (bridge.references > 0) {
    return;
  }
  bridge.stop();
  if (sharedBridge === bridge) {
    sharedBridge = null;
  }
}

/**
 * Test-only seam: swaps the factory used to create the shared bridge singleton and resets reference counting. Not part
 * of the package's public API.
 */
export function __resetSharedBridgeForTesting(factory?: () => OleDbBridge): void {
  if (sharedBridge) {
    sharedBridge.stop();
  }
  sharedBridge = null;
  bridgeFactory = factory ?? (() => new OleDbBridge());
}

/**
 * Builds the records of a result set, keyed by column name, from the rows the helper sends as arrays in column order.
 * Exported for this package's own tests — not part of the public API.
 */
export function toRecords(columns: Array<OleDbColumn>, rows: Array<Array<OleDbValue>>): Array<OleDbRecord> {
  return rows.map(row => {
    const record: OleDbRecord = {};
    columns.forEach((column, index) => {
      record[column.name] = row[index] ?? null;
    });
    return record;
  });
}

/** A text value of a schema rowset, empty when null */
function asString(value: OleDbValue | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}

/** Orders names the same way on every machine, whatever its locale */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The helper applies the timeouts itself: it only fails to answer past them when the provider does not return. No limit without timeout. */
function answerLimit(timeout: number | undefined, what: string): AnswerLimit | undefined {
  return timeout && timeout > 0
    ? { delay: timeout + ANSWER_MARGIN, message: `${what} timed out after ${timeout} ms: the OLE DB provider does not respond` }
    : undefined;
}

/**
 * One logical OLE DB connection. Any number of `OleDbConnection`s — against the same or different providers and
 * databases — share a single OIBusOleDbWindows child process, spawned lazily on the first `connect()` and stopped once
 * the last connection is closed. Each connection has its own `OleDbConnection` on the .NET side, which runs its queries
 * one at a time, in call order; queries on different connections run concurrently.
 *
 * The OLE DB provider named in the connection string (`Provider=...`) must be installed on the machine, in its 64-bit
 * version: this package bundles no provider.
 */
export class OleDbConnection {
  private closed = false;

  private constructor(
    private readonly id: string,
    private readonly bridge: OleDbBridge,
    readonly info: OleDbConnectionInfo
  ) {}

  static async connect(connectionString: string, options: OleDbConnectOptions = {}): Promise<OleDbConnection> {
    if (process.platform !== 'win32') {
      throw new Error('OLE DB requires Windows');
    }
    const bridge = acquireBridge();
    const id = crypto.randomUUID();
    try {
      const response = await bridge.send(
        { command: 'connect', id, connectionString, connectionTimeout: options.connectionTimeout },
        answerLimit(options.connectionTimeout, 'Connection')
      );
      if (!response.ok) {
        throw new Error(response.error ?? 'Unknown error while connecting');
      }
      return new OleDbConnection(id, bridge, response.info!);
    } catch (error) {
      releaseBridge(bridge);
      throw error;
    }
  }

  /**
   * Runs the SQL text and returns the columns and the records of its first result set (none for a statement returning
   * no result set). On failure (provider error, timeout, connection lost...), rejects with the provider's message;
   * logging it is left to the caller. A connection whose query failed because the connection was lost, or because the
   * provider did not stop it after its timeout, stays unusable: disconnect it and open a new one. A result larger than
   * 256 MB is refused.
   */
  async query(sql: string, options: OleDbQueryOptions = {}): Promise<OleDbQueryResult> {
    if (this.closed) {
      throw new Error('Connection is closed');
    }
    const response = await this.bridge.send(
      { command: 'query', id: this.id, sql, timeout: options.timeout },
      answerLimit(options.timeout, 'Query')
    );
    if (response.error) {
      throw new Error(response.error);
    }
    const columns = response.columns ?? [];
    return { columns, records: toRecords(columns, response.rows ?? []) };
  }

  /**
   * The tables of the database (the TABLES schema rowset), ordered by catalog, schema and name: the ones a query can read
   * (see `DEFAULT_TABLE_TYPES`) unless `types` says otherwise. Rejects with the provider's message when it does not
   * support schema rowsets.
   */
  async tables(options: OleDbTablesOptions = {}): Promise<Array<OleDbTable>> {
    const types = options.types ?? DEFAULT_TABLE_TYPES;
    const records = await this.schema('tables', [options.catalog || null, options.schema || null, null, null], options);
    return records
      .map(record => ({
        catalog: asString(record.TABLE_CATALOG),
        schema: asString(record.TABLE_SCHEMA),
        name: asString(record.TABLE_NAME),
        type: asString(record.TABLE_TYPE)
      }))
      .filter(table => types.includes(table.type))
      .sort((a, b) => compare(a.catalog, b.catalog) || compare(a.schema, b.schema) || compare(a.name, b.name));
  }

  /** The columns of a table (the COLUMNS schema rowset), in their order in the table. */
  async columns(table: OleDbTableReference, options: OleDbSchemaOptions = {}): Promise<Array<OleDbTableColumn>> {
    const records = await this.schema('columns', [table.catalog || null, table.schema || null, table.name, null], options);
    return records
      .map(record => {
        const typeCode = Number(record.DATA_TYPE);
        return {
          name: asString(record.COLUMN_NAME),
          ordinal: Number(record.ORDINAL_POSITION),
          type: oleDbTypeName(typeCode),
          typeCode,
          nullable: record.IS_NULLABLE === true
        };
      })
      .sort((a, b) => a.ordinal - b.ordinal);
  }

  /**
   * The columns of the primary key of a table (the PRIMARY_KEYS schema rowset), in their order in the key - none when it
   * has no primary key. Not every provider supports this rowset: it then rejects with the provider's message.
   */
  async primaryKeys(table: OleDbTableReference, options: OleDbSchemaOptions = {}): Promise<Array<string>> {
    const records = await this.schema('primaryKeys', [table.catalog || null, table.schema || null, table.name], options);
    return records.sort((a, b) => Number(a.ORDINAL) - Number(b.ORDINAL)).map(record => asString(record.COLUMN_NAME));
  }

  private async schema(
    rowset: OleDbSchemaRowset,
    restrictions: Array<string | null>,
    options: OleDbSchemaOptions
  ): Promise<Array<OleDbRecord>> {
    if (this.closed) {
      throw new Error('Connection is closed');
    }
    const response = await this.bridge.send(
      { command: 'schema', id: this.id, rowset, restrictions, timeout: options.timeout },
      answerLimit(options.timeout, 'Schema request')
    );
    if (response.error) {
      throw new Error(response.error);
    }
    return toRecords(response.columns ?? [], response.rows ?? []);
  }

  /** Closes the connection. What it is still running gets 10 s to end, then is given up: its promise rejects. */
  async disconnect(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      await this.bridge.send(
        { command: 'disconnect', id: this.id },
        { delay: DISCONNECT_TIMEOUT, message: 'Connection closed before the OLE DB provider answered', immediate: true }
      );
    } catch {
      // Best-effort: the helper may already be gone (crash, prior stop). Either way this connection's slot on the
      // shared bridge is released below.
    } finally {
      releaseBridge(this.bridge);
    }
  }
}
