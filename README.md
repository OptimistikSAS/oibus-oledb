# @oibus/oledb

A Windows-only npm package: a small .NET console app running SQL queries through OLE DB
(`System.Data.OleDb`), plus the TypeScript driver (`src/index.ts`) that spawns and talks to it. A
standalone driver for querying OLE DB data sources from Node.js on Windows — no dependency on any
other project. It replaces the OLE DB part of the former OIBus Agent Windows service.

Instead of installing a separate, long-running Windows Service, the calling process spawns this
package's helper itself as a local child process on demand, talks to it over a small stdio JSON
protocol, and stops it once its last connection is closed.

## License & third-party notices

This repository's own source (`Program.cs`, `src/`) is licensed under the EUPL-1.2 — see
[LICENSE](LICENSE). The published Windows binary additionally embeds, unmodified and not covered by
the EUPL, `System.Data.OleDb` (with its dependencies) and the .NET runtime (self-contained publish),
licensed under the **MIT License** (Copyright (c) .NET Foundation and Contributors), with the .NET
runtime's own third-party notices. The full license texts are in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md), and the `runtimes/win-x64/` folder ships them next
to the executable.

**No OLE DB provider is included.** The provider named by the `Provider` keyword of a connection
string (Microsoft OLE DB Driver for SQL Server, Oracle Provider for OLE DB, a historian's own
provider...) must be installed on the machine by its owner, under its own license, and is loaded by
Windows at runtime.

## Install

```bash
npm install @oibus/oledb
```

Windows only (`os: ["win32"]` in `package.json` — npm will refuse to install it on any other
platform), x64 only. The helper is a 64-bit process: it can only load **64-bit** OLE DB providers
(for instance, `Microsoft.Jet.OLEDB.4.0` only exists in 32 bits: use `Microsoft.ACE.OLEDB.12.0` or
`16.0` 64-bit instead).

```ts
import { OleDbConnection } from '@oibus/oledb';

const connection = await OleDbConnection.connect('Provider=MSOLEDBSQL;Data Source=localhost;Initial Catalog=oibus;Integrated Security=SSPI', {
  connectionTimeout: 15_000
});
const { columns, records } = await connection.query('SELECT timestamp, reference, value FROM logs', { timeout: 30_000 });
// columns: [{ name: 'timestamp', type: 'datetime', dataTypeName: 'DBTYPE_DBTIMESTAMP' }, ...]
// records: [{ timestamp: '2026-01-01T10:00:00.000', reference: 'a', value: 12.5 }, ...]
await connection.disconnect();
```

## Values

`query()` returns the first result set of the SQL text: its `columns` (name, type category and the
provider's own type name) and its `records`, one object per row keyed by column name (when several
columns share a name, the last one wins; unnamed columns, like `COUNT(*)` with some providers, are
named `Column<position>`). A statement returning no result set gives no column and no record. A result
larger than 256 MB is refused with an error: query less data at once. This size is the one of its JSON
text, plus 8 bytes per value and 32 bytes per row, since many short values take far more memory than
their text.

| Column type      | JSON value                                                                                            |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| `string`         | string                                                                                                |
| `number`         | number, rounded to about 16 digits for a decimal; a 64-bit integer or a decimal beyond `Number.MAX_SAFE_INTEGER` or a non-finite float is given as a string |
| `boolean`        | boolean                                                                                               |
| `datetime`       | ISO 8601 string with milliseconds and **no offset** (`2026-01-01T10:00:00.000`)                       |
| `datetimeoffset` | ISO 8601 string with its offset (`2026-01-01T10:00:00.000+01:00`)                                     |
| `binary`         | base64 string                                                                                         |
| `other`          | invariant-culture string (GUID, time span...)                                                         |

`NULL` gives `null`. OLE DB timestamps carry no time zone: a `datetime` value is the source's own
local date and time, and interpreting it (in UTC, or in the time zone of the database) is the
caller's job. A value the provider fails to convert gives `null` instead of failing the query.

## Schema

The tables of the database, their columns and their primary key come from the OLE DB schema
rowsets (TABLES, COLUMNS, PRIMARY_KEYS), the same way whatever the provider — as long as it supports
them, which relational providers do (a provider that doesn't fails with its own message):

```ts
const tables = await connection.tables({ catalog: connection.info.database, timeout: 30_000 });
// [{ catalog: 'oibus', schema: 'dbo', name: 'logs', type: 'TABLE' }, ...] - see below for the types listed
const columns = await connection.columns({ catalog: 'oibus', schema: 'dbo', name: 'logs' });
// [{ name: 'timestamp', ordinal: 1, type: 'DBTimeStamp', typeCode: 135, nullable: false }, ...]
const primaryKey = await connection.primaryKeys({ catalog: 'oibus', schema: 'dbo', name: 'logs' });
// ['timestamp']
```

`tables()` lists the tables a query can read (`DEFAULT_TABLE_TYPES`): tables, views, synonyms,
aliases and linked tables (`LINK` and `PASS-THROUGH` with Access), but no system table or view and no
temporary table — pass `types` to list others.

A column `type` is the name `System.Data.OleDb.OleDbType` gives its OLE DB type (plus `DBTime2` and
`DBTimeStampOffset`, from SQL Server), or its code when unknown. To write SQL with these names,
`connection.info` tells how the provider quotes identifiers (`quotePrefix`/`quoteSuffix`: `"` and
`"`, `[` and `]`...) and separates a schema or a catalog from a table name (`schemaSeparator`,
`catalogSeparator`) — empty when the provider doesn't report them.

## Timeouts

- `connectionTimeout` (ms): enforced by the helper itself, since `OleDbConnection.ConnectionTimeout`
  is read-only and provider-specific. On expiry, `connect()` rejects right away, and the pending
  connection is disposed if the provider ever gives up.
- `timeout` (ms) of `query()`: applied twice — as `OleDbCommand.CommandTimeout` (in seconds, rounded
  up, for the providers supporting it), and as a cancellation of the command (`OleDbCommand.Cancel()`)
  after `timeout` ms, also checked between rows while a large result set is read. The query then
  rejects with `Query timed out after <timeout> ms`.
- `timeout` (ms) of `tables()`, `columns()` and `primaryKeys()`: a provider cannot be cancelled while
  it reads a schema rowset, so on expiry the request rejects with `Schema request timed out after
  <timeout> ms` and the connection is dropped (disposed once the provider gives up): disconnect it and
  open a new one.

Not set (or 0): no timeout at all, not even the 30 s `OleDbCommand` applies by default.

The driver itself waits 5 s more than the timeout of a request, for a provider that ignores the
cancellation: the request then rejects with `<...> timed out after <timeout> ms: the OLE DB provider does
not respond`. `disconnect()` gives what the connection is still running 10 s to end.

A call that does not return cannot be interrupted: only the end of the process running it ends it. So
when a provider does not answer in time, the driver gives up the connection (its next requests are
rejected with `"Not connected"`) and **retires** the helper process: the other connections it holds keep
working, new connections get a new process, and the old one is stopped with its last connection.

## Architecture

A single .NET helper process, spawned lazily on the first `connect()` call and stopped once the
last open connection disconnects, multiplexes any number of concurrent logical connections over one
stdio JSON protocol: each connection is tracked by a UUID `id`, and every request/response carries a
`requestId` so responses (which can arrive out of order across connections) get matched back to the
right caller. Commands on the same connection id run in strict arrival order (an OLE DB connection
runs one command at a time), while commands on different connection ids run concurrently. When
stdin closes, the process drains all in-flight work before exiting, for 30 s at most.

Each connection gets its own `OleDbConnection` on the .NET side, so different connections can target
different providers and databases. **Connect is idempotent and self-healing**: an open connection is
kept as is, a connection that is no longer open is dropped and opened again, and a connection that
fails to open is never kept. **No auto-connect on query** — `query` returns `"Not connected"` if the
id is unknown: a caller connects explicitly first and owns its reconnection policy. A connection
whose query failed because the database link was lost stays unusable: disconnect it and open a new
one.

stdin and stdout are read and written as UTF-8 explicitly, whatever the console code page, so
non-ASCII SQL text and values go through unchanged. If the helper exits unexpectedly, every pending
request is rejected with its exit code and the end of what it wrote to stderr (where the .NET
runtime reports crashes), and the next connection starts a new one.

## Works inside a `pkg`-bundled application too

Inside a [`@yao-pkg/pkg`](https://github.com/yao-pkg/pkg) bundle, paths resolved relative to
`__dirname` point into pkg's virtual snapshot filesystem: `fs` reads them, but
`child_process.spawn()` needs a real file. So when `process.pkg` is set, `resolveOleDbBinaryPath()`
extracts the embedded helper to `<extract dir>/oibus-oledb/<content hash>/OIBusOleDbWindows.exe` and
spawns it from there. The extract dir is the folder named by the `OIBUS_OLEDB_EXTRACT_DIR` environment
variable, or else the local application data folder of the Windows account running the process
(`%LOCALAPPDATA%`), which other users cannot write to.

The folder is named after the helper's content: several applications on the same machine (two
OIBus services, for instance) share one extracted copy per helper version, an already extracted copy
is reused (Windows forbids replacing an executable while it runs), and a new version goes to its own
folder. A copy is written under a per-process temporary name and renamed into place (atomic on the
same volume), so that no process ever spawns a partially written file.

An extracted copy is only spawned once its SHA-256 matches the embedded helper. An altered copy is
replaced; when it cannot be replaced because another process runs it, the connection fails instead of
running it. Any other file found next to the helper is removed first, so that it
runs from a folder holding nothing else. When `OIBUS_OLEDB_EXTRACT_DIR` is set, point it to a folder only the
service account can write to (for OIBus, a folder of its data folder, for instance).

The consuming application still needs to tell `pkg` to embed the helper. Add the `runtimes/win-x64`
folder to its `pkg.assets`:

```json
"pkg": {
  "assets": ["node_modules/@oibus/oledb/runtimes/win-x64/**/*"]
}
```

## Protocol

Newline-delimited JSON on stdin/stdout, requests/responses correlated by `requestId`. `ok` only ever
appears on `connect`/`disconnect`; `query` and `schema` responses carry no `ok` at all — `error`'s
presence is the only failure signal, and `"abandoned": true` next to it tells that the call is still
running in the helper (see [Timeouts](#timeouts)). Rows are sent as arrays in column order (the TypeScript side
builds the records). Timeouts are in milliseconds and optional. `schema` reads the `tables`,
`columns` or `primaryKeys` rowset with its OLE DB restrictions (catalog, schema, table... — `null`
for none) and returns it as a query result, with the rowset's own column names.

```jsonc
{"requestId":"1","command":"connect","id":"<connection-uuid>","connectionString":"Provider=MSOLEDBSQL;Data Source=localhost;Integrated Security=SSPI","connectionTimeout":15000}
{"requestId":"2","command":"query","id":"<connection-uuid>","sql":"SELECT timestamp, value FROM logs","timeout":30000}
{"requestId":"3","command":"schema","id":"<connection-uuid>","rowset":"columns","restrictions":["master","dbo","logs",null],"timeout":30000}
{"requestId":"4","command":"disconnect","id":"<connection-uuid>"}
```

Responses:

```jsonc
{"requestId":"1","ok":true,"info":{"provider":"MSOLEDBSQL","dataSource":"localhost","database":"master","serverVersion":"16.00.1000","quotePrefix":"\"","quoteSuffix":"\"","schemaSeparator":".","catalogSeparator":"."}}
{"requestId":"2","columns":[{"name":"timestamp","type":"datetime","dataTypeName":"DBTYPE_DBTIMESTAMP"},{"name":"value","type":"number","dataTypeName":"DBTYPE_R8"}],"rows":[["2026-01-01T10:00:00.000",12.5]]}
{"requestId":"3","columns":[{"name":"TABLE_CATALOG","type":"string","dataTypeName":"String"},{"name":"COLUMN_NAME","type":"string","dataTypeName":"String"},{"name":"DATA_TYPE","type":"number","dataTypeName":"UInt16"}],"rows":[["master","timestamp",135]]}
{"requestId":"4","ok":true}
{"requestId":"5","error":"Query timed out after 30000 ms"}
{"requestId":"6","error":"Schema request timed out after 30000 ms","abandoned":true}
```

## Development

The TypeScript side builds and its unit tests run on any platform (against a fake child process).
The helper builds on any platform with the .NET 11 SDK (`EnableWindowsTargeting`), but only runs on
Windows; Node/npm versions are pinned in `package.json`'s `devEngines` field (on Linux/macOS,
install with `npm install --force`, since the package declares `os: ["win32"]`). They are not pinned in `engines`,
which is published and checked when the package is installed: pnpm skips an optional dependency whose `engines` do not
match, so an exact pin there silently drops the package from an application built with another Node version.

```bash
npm install             # dev dependencies (typescript, tsx, @types/node)
npm run build           # tsc -> dist/index.js + dist/index.d.ts
npm test                # src/**/*.spec.ts: unit tests, plus the integration tests on Windows (see below)
dotnet build            # compiles the .NET helper for quick local testing (bin/Debug/net11.0-windows/...)
npm run build:runtimes  # the self-contained single-file helper, into runtimes/win-x64/ (what gets published)
```

To use a `dotnet build` output instead of `runtimes/win-x64/`:

```powershell
$env:OIBUS_OLEDB_WINDOWS_BINARY = "$(pwd)\bin\Debug\net11.0-windows\OIBusOleDbWindows.exe"
```

`src/helper.integration.spec.ts` runs the real helper against a real provider, on Windows only and
when `OIBUS_OLEDB_INTEGRATION_CONNECTION_STRING` is set. The CI points it at the SQL Server LocalDB
instance of GitHub's Windows runners, through the Microsoft OLE DB Driver for SQL Server, both
installed there:

```powershell
sqllocaldb start MSSQLLocalDB
$env:OIBUS_OLEDB_INTEGRATION_CONNECTION_STRING = 'Provider=MSOLEDBSQL;Data Source=(localdb)\MSSQLLocalDB;Integrated Security=SSPI'
npm test
```

To exercise the helper directly without the TypeScript layer, pipe newline-delimited JSON commands
at the built exe (see [Protocol](#protocol)).

## Release

Releases are made from GitHub, without running or tagging anything on a computer. As in OIBus,
[release-please](https://github.com/googleapis/release-please) prepares the version and the changelog in a
**release pull request** (`.github/workflows/release-please.yml`). Merging it starts the **Publish** workflow
(`.github/workflows/publish.yml`), which publishes this version on npm, after an approval on GitHub and one on npm,
and creates a GitHub release holding the same package.

### Publish a version

1. **Merge the release pull request**, named `chore(main): release <version>`. It is opened, then updated, each
   time a `fix` or a `feat` is merged into `main`, and changes `package.json`, `package-lock.json` and
   `CHANGELOG.md`. Click **Approve workflows to run** in it to start the CI, then approve and merge it.
2. **Approve on GitHub**: a reviewer of the `npm` environment approves the `publish` job, which stages the
   version on npm.
3. **Approve on npm**: a maintainer approves the version with two-factor authentication, in the Staged Packages
   tab of npmjs.com. npm then scans it for malware: it can be installed after about 5 minutes, sometimes more.
4. **Nothing more to do**: once npm serves the package, the workflow creates the `v*` tag and the GitHub
   release, with the package and the changelog of the version.

The workflow can also be started by hand, to try again after a failure: in **Actions > Publish**, click **Run
workflow** on `main`. It publishes all that is on `main`, including what the changelog does not list yet.

Do not change the version, the changelog or the tags by hand: a change of `CHANGELOG.md` starts the workflow, which
refuses a version that already has a tag.

### Choose the version

The version is computed from the [Conventional Commits](https://www.conventionalcommits.org) merged since the last
release: a `fix` bumps the patch, a `feat` the minor, and a breaking change (`feat!`, `fix!`...) the major. Other
types (`ci`, `docs`, `chore`...) do not open a release pull request by themselves.

To choose it instead, run the workflow in **Actions > Release pull request** with the version, e.g. `1.1.0-beta.0`,
then merge the pull request before anything else: the next change merged into `main` brings back the computed
version. A pre-release version goes to the `next` dist-tag of npm instead of `latest`. After one, type the final
version in the same way. When nothing but the version changes, merge a commit with the footer
`Release-As: <version>` instead, since release-please needs a commit to release.

### When something goes wrong

| What happens                                    | What to do                                                                 |
| ----------------------------------------------- | -------------------------------------------------------------------------- |
| The version is already on npm                   | Merge the release pull request first: npm never accepts a version twice    |
| The tag already exists                          | Have an administrator delete it if it was created by mistake               |
| No release pull request is opened               | Check that a `fix` or a `feat` was merged, and that the last one is published |
| `publish` cannot authenticate on npm            | Compare the trusted publisher with the settings below                      |
| `github-release` stops after waiting one hour   | Approve the version on npm, then re-run this job within 7 days             |
| npm blocks the version after its scan           | Appeal from the notification of npm: no tag or release is created          |
| The staged version must not be released         | Reject it on npm, cancel the workflow, merge the fix and start it by hand  |
| A faulty version has been released              | Deprecate it with `npm deprecate`, and publish a fixed one                 |

### Settings it relies on

On GitHub, in the settings of the repository:

- **Environments > `npm`**: required reviewers, deployments from the `main` branch only, no bypass for the
  administrators.
- **Rules**: `main` only changes through a reviewed pull request that passes the CI, and a `v*` tag cannot be
  moved or deleted. The workflow has to be allowed to create these tags.
- **Actions > General**: read-only workflow token by default, and GitHub Actions allowed to create pull requests,
  for the release pull request.

On npmjs.com, in the settings of the package:

- **Trusted publisher**: GitHub Actions, repository `OptimistikSAS/oibus-oledb`, workflow `publish.yml`,
  environment `npm`, allowed to stage a version but not to publish it directly. The environment and the
  allowed actions can be edited. Another repository or workflow file needs a new publisher, which expires when
  it has not published within 2 days: create it right before a release.
- **Publishing access**: two-factor authentication required, and tokens that bypass it disallowed.

In the settings of the `oibus` organization, two-factor authentication is enforced for its members.

### How the workflow is built

It has three jobs, so that nothing installed from npm ever runs with the right to publish:

- `build`, on a Windows runner, with read access only:
  1. `npm run build:runtimes` — runs `build:win-x64` (a plain `dotnet publish -r win-x64
     --self-contained -p:PublishSingleFile=true -o runtimes/win-x64`), so the same command can be run
     locally to reproduce exactly what CI ships.
  2. `npm run build` (the TypeScript side), then the unit and integration tests.
  3. `npm pack`: the tarball is handed over to the next jobs.
- `publish`, which holds the OIDC token of npm Trusted Publishing: it installs nothing, and only runs
  `npm stage publish` on this tarball (scoped public package — `publishConfig.access` in `package.json`
  is already set to `"public"`).
- `github-release`, with the right to write to the repository: it checks that npm serves this very tarball,
  then creates the tag and the release.

The actions are pinned to a commit: a tag can be moved.

`dist/` and `runtimes/` are gitignored (built fresh by CI at publish time, never committed).
