import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OleDbBridge,
  OleDbColumn,
  OleDbConnection,
  __resetSharedBridgeForTesting,
  extractFromPkgSnapshotIfNeeded,
  oleDbTypeName,
  resolveOleDbBinaryPath,
  toRecords
} from './index';

/** A fake child process good enough to drive readline + event listeners the same way a real one would. */
class FakeChildProcess extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = Object.assign(new EventEmitter(), { write: mock.fn((_chunk: string) => true) });
  kill = mock.fn(() => true);

  respond(response: unknown): void {
    this.stdout.write(`${JSON.stringify(response)}\n`);
  }

  request(index: number): Record<string, unknown> {
    return JSON.parse((this.stdin.write.mock.calls[index].arguments[0] as string).trim());
  }

  lastRequest(): Record<string, unknown> {
    return this.request(this.stdin.write.mock.calls.length - 1);
  }
}

const originalPlatform = process.platform;
function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

const setPkg = (enabled: boolean) => {
  if (enabled) {
    (process as unknown as { pkg?: unknown }).pkg = {};
  } else {
    delete (process as unknown as { pkg?: unknown }).pkg;
  }
};

describe('resolveOleDbBinaryPath', () => {
  afterEach(() => {
    delete process.env.OIBUS_OLEDB_WINDOWS_BINARY;
    delete process.env.OIBUS_OLEDB_EXTRACT_DIR;
    setPkg(false);
    mock.restoreAll();
  });

  it('extracts the helper into OIBUS_OLEDB_EXTRACT_DIR when running under pkg', () => {
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oibus-oledb-extract-dir-test-'));
    const originalArch = process.arch;
    const readFileSync = fs.readFileSync;
    const bundledPath = path.join(__dirname, '..', 'runtimes', 'win-x64', 'OIBusOleDbWindows.exe');
    mock.method(fs, 'readFileSync', ((file: fs.PathOrFileDescriptor, options?: unknown) =>
      file === bundledPath ? Buffer.from('bundled helper') : readFileSync(file, options as BufferEncoding)) as typeof fs.readFileSync);
    Object.defineProperty(process, 'arch', { value: 'x64' });
    process.env.OIBUS_OLEDB_EXTRACT_DIR = extractDir;
    setPkg(true);
    try {
      const resolved = resolveOleDbBinaryPath();
      assert.strictEqual(path.dirname(path.dirname(resolved)), path.join(extractDir, 'oibus-oledb'));
      assert.strictEqual(readFileSync(resolved, 'utf8'), 'bundled helper');
    } finally {
      Object.defineProperty(process, 'arch', { value: originalArch });
      fs.rmSync(extractDir, { recursive: true, force: true });
    }
  });

  it('returns the OIBUS_OLEDB_WINDOWS_BINARY override when set', () => {
    process.env.OIBUS_OLEDB_WINDOWS_BINARY = 'C:\\custom\\OIBusOleDbWindows.exe';
    assert.strictEqual(resolveOleDbBinaryPath(), 'C:\\custom\\OIBusOleDbWindows.exe');
  });

  it('resolves the bundled x64 helper', () => {
    const originalArch = process.arch;
    Object.defineProperty(process, 'arch', { value: 'x64' });
    try {
      assert.strictEqual(resolveOleDbBinaryPath(), path.join(__dirname, '..', 'runtimes', 'win-x64', 'OIBusOleDbWindows.exe'));
    } finally {
      Object.defineProperty(process, 'arch', { value: originalArch });
    }
  });

  it('throws for an unsupported architecture', () => {
    const originalArch = process.arch;
    Object.defineProperty(process, 'arch', { value: 'arm64' });
    try {
      assert.throws(() => resolveOleDbBinaryPath(), /Unsupported architecture/);
    } finally {
      Object.defineProperty(process, 'arch', { value: originalArch });
    }
  });
});

// Exercised against throwaway scratch folders (not the package's own `runtimes/` folder or the real temp folder).
describe('extractFromPkgSnapshotIfNeeded', () => {
  let scratchDir: string;
  let tmpDir: string;
  let bundledPath: string;

  beforeEach(() => {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oledb-pkg-test-'));
    tmpDir = path.join(scratchDir, 'tmp');
    bundledPath = path.join(scratchDir, 'OIBusOleDbWindows.exe');
    fs.writeFileSync(bundledPath, 'fake binary contents');
  });

  afterEach(() => {
    setPkg(false);
    mock.restoreAll();
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  it('returns the bundled path unchanged outside of a pkg bundle', () => {
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), bundledPath);
    assert.strictEqual(fs.existsSync(tmpDir), false);
  });

  it('copies the binary to a folder named after its content when running under pkg', () => {
    setPkg(true);
    const resolved = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.strictEqual(path.dirname(path.dirname(resolved)), path.join(tmpDir, 'oibus-oledb'));
    assert.match(path.basename(path.dirname(resolved)), /^[0-9a-f]{16}$/);
    assert.strictEqual(path.basename(resolved), 'OIBusOleDbWindows.exe');
    assert.strictEqual(fs.readFileSync(resolved, 'utf8'), 'fake binary contents');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(resolved)), ['OIBusOleDbWindows.exe'], 'no temporary file left');
  });

  it('reuses an already extracted copy, which may be running', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    const renameSync = mock.method(fs, 'renameSync');
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), first);
    assert.strictEqual(renameSync.mock.calls.length, 0);
  });

  it('extracts another version of the binary to another folder', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    fs.writeFileSync(bundledPath, 'new fake binary contents');
    const second = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.notStrictEqual(second, first);
    assert.strictEqual(fs.readFileSync(second, 'utf8'), 'new fake binary contents');
    assert.strictEqual(fs.readFileSync(first, 'utf8'), 'fake binary contents');
  });

  it('uses the copy of another process that won the extraction race', () => {
    setPkg(true);
    mock.method(fs, 'renameSync', (_from: fs.PathLike, to: fs.PathLike) => {
      fs.writeFileSync(to, 'fake binary contents');
      throw new Error('EPERM: operation not permitted, rename');
    });
    const resolved = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.strictEqual(fs.readFileSync(resolved, 'utf8'), 'fake binary contents');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(resolved)), ['OIBusOleDbWindows.exe'], 'temporary file removed');
  });

  it('replaces an extracted copy that was altered, even with the same size', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    fs.writeFileSync(first, 'FAKE BINARY CONTENTS');
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), first);
    assert.strictEqual(fs.readFileSync(first, 'utf8'), 'fake binary contents');
  });

  it('refuses an altered copy that cannot be replaced (run by another process)', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    fs.writeFileSync(first, 'FAKE BINARY CONTENTS');
    mock.method(fs, 'renameSync', () => {
      throw new Error('EBUSY: resource busy or locked, rename');
    });
    assert.throws(() => extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), /SHA-256 mismatch/);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(first)), ['OIBusOleDbWindows.exe'], 'temporary file removed');
  });

  it('refuses the copy of another process that does not match the bundled binary', () => {
    setPkg(true);
    mock.method(fs, 'renameSync', (_from: fs.PathLike, to: fs.PathLike) => {
      fs.writeFileSync(to, 'tampered contents');
      throw new Error('EPERM: operation not permitted, rename');
    });
    assert.throws(() => extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), /SHA-256 mismatch/);
  });

  it('throws when the copy cannot be renamed into place', () => {
    setPkg(true);
    mock.method(fs, 'renameSync', () => {
      throw new Error('EACCES: permission denied, rename');
    });
    assert.throws(() => extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), /EACCES/);
  });

  it('removes the other files next to the helper, but not the copy another process is writing', () => {
    setPkg(true);
    const extracted = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    const folder = path.dirname(extracted);
    const addFiles = () => {
      fs.writeFileSync(path.join(folder, 'version.dll'), 'other');
      fs.writeFileSync(`${extracted}.config`, 'other');
      fs.mkdirSync(`${extracted}.local`);
      fs.writeFileSync(path.join(`${extracted}.local`, 'version.dll'), 'other');
      fs.writeFileSync(`${extracted}.123.tmp`, 'being written');
    };
    addFiles();
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), extracted);
    assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['OIBusOleDbWindows.exe', 'OIBusOleDbWindows.exe.123.tmp']);

    addFiles();
    fs.rmSync(extracted);
    extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['OIBusOleDbWindows.exe', 'OIBusOleDbWindows.exe.123.tmp']);
  });

  it('extracts to a folder of the Windows account by default, not to the temporary one', () => {
    const originalLocalAppData = process.env.LOCALAPPDATA;
    setPkg(true);
    try {
      process.env.LOCALAPPDATA = path.join(scratchDir, 'local');
      assert.ok(extractFromPkgSnapshotIfNeeded(bundledPath).startsWith(path.join(scratchDir, 'local', 'oibus-oledb')));
      delete process.env.LOCALAPPDATA;
      mock.method(os, 'homedir', () => path.join(scratchDir, 'home'));
      assert.ok(extractFromPkgSnapshotIfNeeded(bundledPath).startsWith(path.join(scratchDir, 'home', 'AppData', 'Local', 'oibus-oledb')));
    } finally {
      if (originalLocalAppData === undefined) {
        delete process.env.LOCALAPPDATA;
      } else {
        process.env.LOCALAPPDATA = originalLocalAppData;
      }
    }
  });
});

describe('toRecords', () => {
  const columns: Array<OleDbColumn> = [
    { name: 'timestamp', type: 'datetime', dataTypeName: 'DBTYPE_DBTIMESTAMP' },
    { name: 'value', type: 'number', dataTypeName: 'DBTYPE_R8' },
    { name: 'label', type: 'string', dataTypeName: 'DBTYPE_WVARCHAR' }
  ];

  it('keys each row by column name', () => {
    assert.deepStrictEqual(
      toRecords(columns, [
        ['2026-01-01T10:00:00.000', 1.5, 'a'],
        ['2026-01-01T11:00:00.000', null, 'b']
      ]),
      [
        { timestamp: '2026-01-01T10:00:00.000', value: 1.5, label: 'a' },
        { timestamp: '2026-01-01T11:00:00.000', value: null, label: 'b' }
      ]
    );
  });

  it('gives null to a missing value', () => {
    assert.deepStrictEqual(toRecords(columns, [['2026-01-01T10:00:00.000']]), [
      { timestamp: '2026-01-01T10:00:00.000', value: null, label: null }
    ]);
  });

  it('keeps the last of several columns sharing a name', () => {
    const duplicated: Array<OleDbColumn> = [
      { name: 'value', type: 'number', dataTypeName: 'DBTYPE_I4' },
      { name: 'value', type: 'string', dataTypeName: 'DBTYPE_WVARCHAR' }
    ];
    assert.deepStrictEqual(toRecords(duplicated, [[1, 'one']]), [{ value: 'one' }]);
  });
});

describe('oleDbTypeName', () => {
  it('names the OLE DB types as System.Data.OleDb does, and the SQL Server date/time ones', () => {
    assert.deepStrictEqual(
      [3, 7, 130, 135, 145, 146].map(oleDbTypeName),
      ['Integer', 'Date', 'WChar', 'DBTimeStamp', 'DBTime2', 'DBTimeStampOffset']
    );
  });

  it('gives the code of an unknown type', () => {
    assert.strictEqual(oleDbTypeName(999), '999');
  });
});

describe('OleDbBridge', () => {
  let lastChild: FakeChildProcess;
  let spawnMock: ReturnType<typeof createSpawnMock>;
  const createSpawnMock = () =>
    mock.fn((_binary: string, _args: Array<string>, _options: unknown) => {
      lastChild = new FakeChildProcess();
      return lastChild as unknown as ReturnType<typeof import('node:child_process').spawn>;
    });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const createBridge = () => new OleDbBridge('binary.exe', spawnMock as any);

  beforeEach(() => {
    spawnMock = createSpawnMock();
  });

  it('spawns the helper lazily, once, with a hidden window', async () => {
    const bridge = createBridge();
    assert.strictEqual(bridge.isRunning, false);
    const first = bridge.send({ command: 'query', id: 'a' });
    const second = bridge.send({ command: 'query', id: 'b' });
    assert.strictEqual(bridge.isRunning, true);
    assert.strictEqual(spawnMock.mock.calls.length, 1);
    assert.strictEqual(spawnMock.mock.calls[0].arguments[0], 'binary.exe');
    assert.deepStrictEqual(spawnMock.mock.calls[0].arguments[2], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    bridge.stop();
    await assert.rejects(first);
    await assert.rejects(second);
  });

  it('tags every outgoing command with a distinct requestId and resolves by matching it back', async () => {
    const bridge = createBridge();
    const first = bridge.send({ command: 'query', id: 'a' });
    const second = bridge.send({ command: 'query', id: 'b' });

    const req1 = lastChild.request(0);
    const req2 = lastChild.request(1);
    assert.notStrictEqual(req1.requestId, req2.requestId);

    // Answer out of order — the second request's response arrives first.
    lastChild.respond({ requestId: req2.requestId, columns: [], rows: [] });
    lastChild.respond({ requestId: req1.requestId, columns: [], rows: [] });

    assert.deepStrictEqual(await second, { requestId: req2.requestId, columns: [], rows: [] });
    assert.deepStrictEqual(await first, { requestId: req1.requestId, columns: [], rows: [] });
  });

  it('ignores lines that are not JSON, have no requestId or answer no pending request', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'query', id: 'a' });
    const { requestId } = lastChild.lastRequest();
    lastChild.stdout.write('not json\n');
    lastChild.respond({ error: 'no request id' });
    lastChild.respond({ requestId: 'unknown', ok: true });
    lastChild.respond({ requestId, ok: true });
    assert.deepStrictEqual(await pending, { requestId, ok: true });
  });

  it('fails every pending request when the process exits unexpectedly, with what it wrote to stderr', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'query', id: 'a' });
    lastChild.stderr.write('Unhandled exception. System.OutOfMemoryException\n');
    await new Promise(resolve => setImmediate(resolve));
    lastChild.emit('exit', 1, null);
    await assert.rejects(pending, {
      message: 'OLE DB helper exited unexpectedly (code 1, signal null): Unhandled exception. System.OutOfMemoryException'
    });
    assert.strictEqual(bridge.isRunning, false);
  });

  it('spawns a new process for the next command after an unexpected exit', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'query', id: 'a' });
    lastChild.emit('exit', null, 'SIGTERM');
    await assert.rejects(pending, { message: 'OLE DB helper exited unexpectedly (code null, signal SIGTERM)' });

    const next = bridge.send({ command: 'query', id: 'a' });
    assert.strictEqual(spawnMock.mock.calls.length, 2);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, columns: [], rows: [] });
    await next;
  });

  it('fails the pending requests when the process cannot be spawned, and spawns another one for the next command', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'connect', id: 'a' });
    lastChild.emit('error', new Error('spawn ENOENT'));
    await assert.rejects(pending, { message: 'spawn ENOENT' });

    const next = bridge.send({ command: 'connect', id: 'b' });
    assert.strictEqual(spawnMock.mock.calls.length, 2);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, ok: true });
    assert.strictEqual((await next).ok, true);
  });

  it('resolves the helper each time it starts a process, when it is not given one', async () => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const bridge = new OleDbBridge(undefined, spawnMock as any);
      for (const binary of ['first.exe', 'second.exe']) {
        process.env.OIBUS_OLEDB_WINDOWS_BINARY = binary;
        const pending = bridge.send({ command: 'x', id: 'a' });
        lastChild.emit('exit', 1, null);
        await assert.rejects(pending);
      }
      assert.deepStrictEqual(
        spawnMock.mock.calls.map(call => call.arguments[0]),
        ['first.exe', 'second.exe']
      );
    } finally {
      delete process.env.OIBUS_OLEDB_WINDOWS_BINARY;
    }
  });

  it('stop() kills the process and rejects anything still pending', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'query', id: 'a' });
    bridge.stop();
    await assert.rejects(pending, { message: 'OLE DB helper process was stopped' });
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    assert.strictEqual(bridge.isRunning, false);
  });

  it('ignores the late exit and error events of a stopped process', async () => {
    const bridge = createBridge();
    bridge.send({ command: 'query', id: 'a' }).catch(() => undefined);
    const stoppedChild = lastChild;
    bridge.stop();

    const pending = bridge.send({ command: 'query', id: 'a' });
    stoppedChild.emit('exit', null, 'SIGTERM');
    stoppedChild.emit('error', new Error('kill EPERM'));
    assert.strictEqual(bridge.isRunning, true);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, columns: [], rows: [] });
    await pending;
  });

  it('reads answers split over several chunks, and several answers in one chunk', async () => {
    const bridge = createBridge();
    const first = bridge.send({ command: 'x', id: 'a' });
    const second = bridge.send({ command: 'x', id: 'b' });
    const [answer1, answer2] = [0, 1].map(index => Buffer.from(`${JSON.stringify({ requestId: lastChild.request(index).requestId, error: 'é€' })}\r\n`));
    const all = Buffer.concat([answer1, answer2]);
    // Cut in the middle of the "é"
    const cut = all.indexOf(0xc3) + 1;
    lastChild.stdout.write(all.subarray(0, cut));
    lastChild.stdout.write(all.subarray(cut));
    assert.strictEqual((await first).error, 'é€');
    assert.strictEqual((await second).error, 'é€');
  });

  it('fails the pending requests, instead of the application, when the helper can no longer be written to', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'x', id: 'a' });
    lastChild.stdin.emit('error', new Error('write EPIPE'));
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    lastChild.emit('exit', 3, null);
    await assert.rejects(pending, { message: 'OLE DB helper exited unexpectedly (code 3, signal null)' });
  });

  it('fails the pending requests, and replaces the helper, when an answer is too long to be read', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'x', id: 'a' });
    const failure = assert.rejects(pending, { message: 'OLE DB helper sent an answer that cannot be read: line longer than 500000000 bytes' });
    const chunk = Buffer.alloc(100_000_000, 'a');
    for (let i = 0; i < 6; i++) {
      lastChild.stdout.write(chunk);
    }
    await failure;
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    assert.strictEqual(bridge.isRunning, false);
  });
});

describe('OleDbConnection', () => {
  let lastChild: FakeChildProcess;
  let spawnMock: ReturnType<typeof mock.fn>;
  const info = {
    provider: 'MSOLEDBSQL',
    dataSource: 'localhost',
    database: 'oibus',
    serverVersion: '16.00.1000',
    quotePrefix: '"',
    quoteSuffix: '"',
    schemaSeparator: '.',
    catalogSeparator: '.'
  };
  const connectionString = 'Provider=MSOLEDBSQL;Data Source=localhost;Initial Catalog=oibus;Integrated Security=SSPI';

  const connect = async (options?: { connectionTimeout?: number }) => {
    const connectPromise = OleDbConnection.connect(connectionString, options);
    lastChild.respond({ ...lastChild.lastRequest(), ok: true, info });
    return connectPromise;
  };
  const disconnect = async (connection: OleDbConnection) => {
    const disconnectPromise = connection.disconnect();
    lastChild.respond({ ...lastChild.lastRequest(), ok: true });
    await disconnectPromise;
  };

  beforeEach(() => {
    spawnMock = mock.fn((_binary: string, _args: Array<string>, _options: unknown) => {
      lastChild = new FakeChildProcess();
      return lastChild;
    });
    setPlatform('win32');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    __resetSharedBridgeForTesting(() => new OleDbBridge('binary.exe', spawnMock as any));
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    __resetSharedBridgeForTesting();
  });

  it('rejects immediately on a non-Windows platform without touching the shared bridge', async () => {
    setPlatform('linux');
    await assert.rejects(OleDbConnection.connect(connectionString), { message: 'OLE DB requires Windows' });
    assert.strictEqual(spawnMock.mock.calls.length, 0);
  });

  it('connects with the connection string and timeout and exposes the connection info', async () => {
    const connectPromise = OleDbConnection.connect(connectionString, { connectionTimeout: 5000 });
    const request = lastChild.lastRequest();
    assert.deepStrictEqual(
      { command: request.command, connectionString: request.connectionString, connectionTimeout: request.connectionTimeout },
      { command: 'connect', connectionString, connectionTimeout: 5000 }
    );
    assert.match(request.id as string, /^[0-9a-f-]{36}$/);
    lastChild.respond({ ...request, ok: true, info });
    const connection = await connectPromise;
    assert.deepStrictEqual(connection.info, info);
  });

  it('sends no connection timeout when none is given', async () => {
    await connect();
    assert.strictEqual(lastChild.request(0).connectionTimeout, undefined);
  });

  it('releases the shared process reference when connect() itself fails', async () => {
    const failingPromise = OleDbConnection.connect(connectionString);
    lastChild.respond({ ...lastChild.lastRequest(), error: "The 'MSOLEDBSQL' provider is not registered on the local machine." });
    await assert.rejects(failingPromise, { message: "The 'MSOLEDBSQL' provider is not registered on the local machine." });
    assert.strictEqual(lastChild.kill.mock.calls.length, 1, 'nothing else was using the process, so it is torn down');

    await connect();
    assert.strictEqual(spawnMock.mock.calls.length, 2, 'a fresh process is spawned for the next attempt');
  });

  it('rejects with a generic message when connect() fails without error', async () => {
    const failingPromise = OleDbConnection.connect(connectionString);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId });
    await assert.rejects(failingPromise, { message: 'Unknown error while connecting' });
  });

  it('query() sends the SQL and timeout and returns the columns and records', async () => {
    const connection = await connect();
    const queryPromise = connection.query('SELECT timestamp, value FROM logs', { timeout: 15000 });
    const request = lastChild.lastRequest();
    assert.deepStrictEqual(
      { command: request.command, id: request.id, sql: request.sql, timeout: request.timeout },
      { command: 'query', id: lastChild.request(0).id, sql: 'SELECT timestamp, value FROM logs', timeout: 15000 }
    );
    const columns = [
      { name: 'timestamp', type: 'datetime', dataTypeName: 'DBTYPE_DBTIMESTAMP' },
      { name: 'value', type: 'number', dataTypeName: 'DBTYPE_R8' }
    ];
    lastChild.respond({ requestId: request.requestId, columns, rows: [['2026-01-01T10:00:00.000', 12.5]] });
    assert.deepStrictEqual(await queryPromise, { columns, records: [{ timestamp: '2026-01-01T10:00:00.000', value: 12.5 }] });
  });

  it('query() returns no column and no record for a statement without result set', async () => {
    const connection = await connect();
    const queryPromise = connection.query('UPDATE logs SET value = 0');
    const request = lastChild.lastRequest();
    assert.strictEqual(request.timeout, undefined);
    lastChild.respond({ requestId: request.requestId });
    assert.deepStrictEqual(await queryPromise, { columns: [], records: [] });
  });

  it('query() rejects when the helper reports a failure', async () => {
    const connection = await connect();
    const queryPromise = connection.query('SELECT * FROM missing');
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, error: "Invalid object name 'missing'." });
    await assert.rejects(queryPromise, { message: "Invalid object name 'missing'." });
  });

  it('query() rejects once the connection is closed', async () => {
    const connection = await connect();
    await disconnect(connection);
    await assert.rejects(connection.query('SELECT 1'), { message: 'Connection is closed' });
  });

  describe('schema', () => {
    const textColumn = (name: string) => ({ name, type: 'string', dataTypeName: 'String' });
    const numberColumn = (name: string) => ({ name, type: 'number', dataTypeName: 'Int64' });

    it('tables() reads the tables rowset and keeps the ones a query can read, ordered', async () => {
      const connection = await connect();
      const tablesPromise = connection.tables({ timeout: 5000 });
      const request = lastChild.lastRequest();
      assert.deepStrictEqual(
        { command: request.command, id: request.id, rowset: request.rowset, restrictions: request.restrictions, timeout: request.timeout },
        { command: 'schema', id: lastChild.request(0).id, rowset: 'tables', restrictions: [null, null, null, null], timeout: 5000 }
      );
      lastChild.respond({
        requestId: request.requestId,
        columns: ['TABLE_CATALOG', 'TABLE_SCHEMA', 'TABLE_NAME', 'TABLE_TYPE', 'DESCRIPTION'].map(textColumn),
        rows: [
          ['oibus', 'dbo', 'measures', 'TABLE', null],
          ['oibus', 'sys', 'objects', 'SYSTEM TABLE', null],
          ['oibus', 'INFORMATION_SCHEMA', 'TABLES', 'SYSTEM VIEW', null],
          ['oibus', 'dbo', 'last_values', 'VIEW', null],
          ['oibus', 'dbo', '#scratch', 'LOCAL TEMPORARY', null],
          ['oibus', 'hist', 'archive', 'SYNONYM', null],
          [null, null, 'remote', 'LINK', null],
          [null, null, 'logs', 'TABLE', null]
        ]
      });
      assert.deepStrictEqual(await tablesPromise, [
        { catalog: '', schema: '', name: 'logs', type: 'TABLE' },
        { catalog: '', schema: '', name: 'remote', type: 'LINK' },
        { catalog: 'oibus', schema: 'dbo', name: 'last_values', type: 'VIEW' },
        { catalog: 'oibus', schema: 'dbo', name: 'measures', type: 'TABLE' },
        { catalog: 'oibus', schema: 'hist', name: 'archive', type: 'SYNONYM' }
      ]);
    });

    it('tables() restricts the catalog and the schema and keeps the types asked for', async () => {
      const connection = await connect();
      const tablesPromise = connection.tables({ catalog: 'oibus', schema: 'sys', types: ['SYSTEM TABLE'] });
      const request = lastChild.lastRequest();
      assert.deepStrictEqual(request.restrictions, ['oibus', 'sys', null, null]);
      assert.strictEqual(request.timeout, undefined);
      lastChild.respond({
        requestId: request.requestId,
        columns: ['TABLE_CATALOG', 'TABLE_SCHEMA', 'TABLE_NAME', 'TABLE_TYPE'].map(textColumn),
        rows: [
          ['oibus', 'sys', 'objects', 'SYSTEM TABLE'],
          ['oibus', 'sys', 'all_columns', 'VIEW']
        ]
      });
      assert.deepStrictEqual(await tablesPromise, [{ catalog: 'oibus', schema: 'sys', name: 'objects', type: 'SYSTEM TABLE' }]);
    });

    it('columns() reads the columns rowset of a table, in their order in the table', async () => {
      const connection = await connect();
      const columnsPromise = connection.columns({ catalog: '', schema: 'dbo', name: 'measures' }, { timeout: 5000 });
      const request = lastChild.lastRequest();
      assert.deepStrictEqual(
        { rowset: request.rowset, restrictions: request.restrictions, timeout: request.timeout },
        { rowset: 'columns', restrictions: [null, 'dbo', 'measures', null], timeout: 5000 }
      );
      lastChild.respond({
        requestId: request.requestId,
        columns: [
          textColumn('COLUMN_NAME'),
          numberColumn('ORDINAL_POSITION'),
          numberColumn('DATA_TYPE'),
          { name: 'IS_NULLABLE', type: 'boolean', dataTypeName: 'Boolean' }
        ],
        rows: [
          ['value', 3, 5, true],
          ['id', 1, 3, false],
          ['timestamp', 2, 135, false],
          ['payload', 4, 999, true]
        ]
      });
      assert.deepStrictEqual(await columnsPromise, [
        { name: 'id', ordinal: 1, type: 'Integer', typeCode: 3, nullable: false },
        { name: 'timestamp', ordinal: 2, type: 'DBTimeStamp', typeCode: 135, nullable: false },
        { name: 'value', ordinal: 3, type: 'Double', typeCode: 5, nullable: true },
        { name: 'payload', ordinal: 4, type: '999', typeCode: 999, nullable: true }
      ]);
    });

    it('primaryKeys() reads the primary keys rowset of a table, in their order in the key', async () => {
      const connection = await connect();
      const keysPromise = connection.primaryKeys({ name: 'measures' });
      const request = lastChild.lastRequest();
      assert.deepStrictEqual(
        { rowset: request.rowset, restrictions: request.restrictions },
        { rowset: 'primaryKeys', restrictions: [null, null, 'measures'] }
      );
      lastChild.respond({
        requestId: request.requestId,
        columns: [textColumn('COLUMN_NAME'), numberColumn('ORDINAL')],
        rows: [
          ['timestamp', 2],
          ['id', 1]
        ]
      });
      assert.deepStrictEqual(await keysPromise, ['id', 'timestamp']);
    });

    it('rejects when the helper reports a failure, or gives nothing for no rowset', async () => {
      const connection = await connect();
      const failing = connection.tables();
      lastChild.respond({ requestId: lastChild.lastRequest().requestId, error: 'The provider does not support schema rowsets' });
      await assert.rejects(failing, { message: 'The provider does not support schema rowsets' });

      const empty = connection.primaryKeys({ name: 'measures' });
      lastChild.respond({ requestId: lastChild.lastRequest().requestId });
      assert.deepStrictEqual(await empty, []);
    });

    it('rejects once the connection is closed', async () => {
      const connection = await connect();
      await disconnect(connection);
      await assert.rejects(connection.tables(), { message: 'Connection is closed' });
    });
  });

  it('shares one process across two concurrent connections and answers both independently', async () => {
    const first = await connect();
    const second = await connect();
    assert.strictEqual(spawnMock.mock.calls.length, 1, 'only one helper process for both connections');

    const queryA = first.query('SELECT a FROM t');
    const queryB = second.query('SELECT b FROM t');
    const reqA = lastChild.request(2);
    const reqB = lastChild.request(3);
    assert.notStrictEqual(reqA.id, reqB.id, 'each connection keeps its own id');

    // Answer B first, then A — order must not matter.
    lastChild.respond({ requestId: reqB.requestId, columns: [{ name: 'b', type: 'number', dataTypeName: 'DBTYPE_I4' }], rows: [[2]] });
    lastChild.respond({ requestId: reqA.requestId, columns: [{ name: 'a', type: 'number', dataTypeName: 'DBTYPE_I4' }], rows: [[1]] });
    assert.deepStrictEqual((await queryB).records, [{ b: 2 }]);
    assert.deepStrictEqual((await queryA).records, [{ a: 1 }]);
  });

  it('keeps the shared process alive until the last connection disconnects', async () => {
    const first = await connect();
    const second = await connect();

    await disconnect(first);
    assert.strictEqual(lastChild.kill.mock.calls.length, 0, 'still one connection using the shared process');

    await disconnect(second);
    assert.strictEqual(lastChild.kill.mock.calls.length, 1, 'process stopped once the last connection left');
  });

  it('disconnect() is idempotent', async () => {
    const connection = await connect();
    await disconnect(connection);
    await assert.doesNotReject(connection.disconnect());
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);
  });

  it('disconnect() releases the shared process even when the helper is gone', async () => {
    const connection = await connect();
    const disconnectPromise = connection.disconnect();
    lastChild.emit('exit', 1, null);
    await assert.doesNotReject(disconnectPromise);

    await connect();
    assert.strictEqual(spawnMock.mock.calls.length, 2, 'a fresh process is spawned for the next connection');
  });

  it('uses another process for the new connections when the helper gave up on a call still running in it', async () => {
    const connection = await connect();
    const firstChild = lastChild;
    const failing = connection.tables({ timeout: 1000 });
    firstChild.respond({ requestId: firstChild.lastRequest().requestId, error: 'timed out', abandoned: true });
    await assert.rejects(failing, { message: 'timed out' });
    await connect();
    assert.strictEqual(spawnMock.mock.calls.length, 2);
    const disconnected = connection.disconnect();
    firstChild.respond({ requestId: firstChild.lastRequest().requestId, ok: true });
    await disconnected;
    assert.strictEqual(firstChild.kill.mock.calls.length, 1);
  });

  describe('when a call does not return', () => {
    beforeEach(() => {
      mock.timers.enable({ apis: ['setTimeout'] });
    });

    afterEach(() => {
      mock.timers.reset();
    });

    it('gives up its connection, and uses another process for the new ones', async () => {
      const connection = await connect();
      const other = await connect();
      const firstChild = lastChild;
      const id = firstChild.request(0).id;

      const stuck = assert.rejects(connection.query('SELECT 1', { timeout: 30_000 }), { message: 'Query timed out after 30000 ms: the OLE DB provider does not respond' });
      mock.timers.tick(35_000 - 1);
      assert.strictEqual(firstChild.stdin.write.mock.calls.length, 3, 'still waiting');
      mock.timers.tick(1);
      await stuck;
      assert.deepStrictEqual(firstChild.lastRequest(), { command: 'disconnect', id }, 'closed should the call end after all');
      await assert.rejects(connection.query('SELECT 1', { timeout: 30_000 }), { message: 'Not connected' });

      // The other connection still works, on the same process
      const answered = other.query('SELECT 1', { timeout: 30_000 });
      firstChild.respond({ requestId: firstChild.lastRequest().requestId, rows: [] });
      await answered;

      const replacement = await connect();
      assert.strictEqual(spawnMock.mock.calls.length, 2);
      const secondChild = lastChild;

      // Not waited for: the helper would not answer
      await connection.disconnect();
      assert.strictEqual(firstChild.kill.mock.calls.length, 0, 'still used by the other connection');
      const otherDisconnect = other.disconnect();
      firstChild.respond({ requestId: firstChild.lastRequest().requestId, ok: true });
      await otherDisconnect;
      assert.strictEqual(firstChild.kill.mock.calls.length, 1, 'stopped with its last connection');
      assert.strictEqual(secondChild.kill.mock.calls.length, 0);
      await disconnect(replacement);
      assert.strictEqual(secondChild.kill.mock.calls.length, 1);
    });

    it('counts the time of a call from the end of the previous one of its connection', async () => {
      const connection = await connect();
      const first = connection.query('SELECT 1', { timeout: 30_000 });
      const second = connection.query('SELECT 1', { timeout: 30_000 });
      mock.timers.tick(35_000 - 1);
      lastChild.respond({ requestId: lastChild.request(1).requestId, rows: [] });
      await first;
      mock.timers.tick(35_000 - 1);
      lastChild.respond({ requestId: lastChild.request(2).requestId, rows: [] });
      await second;
    });

    it('does not wait for it more than 10 s to disconnect', async () => {
      const connection = await connect();
      const other = await connect();
      const running = assert.rejects(connection.query('SELECT 1', { timeout: 30_000 }), { message: /^Connection closed before / });
      const disconnected = connection.disconnect();
      mock.timers.tick(10_000);
      await disconnected;
      await running;
      assert.strictEqual(lastChild.kill.mock.calls.length, 0, 'still used by the other connection');
      await disconnect(other);
      assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    });
  });
});
