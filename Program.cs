using System.Collections.Concurrent;
using System.Data;
using System.Data.OleDb;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Runtime.ExceptionServices;
using System.Text;
using System.Text.Json.Nodes;

// A single process shared by every caller of this package's OleDbBridge/OleDbConnection. Each logical
// connection gets its own OleDbConnection, keyed by a UUID `id` — different connections can target
// different providers and databases.
//
// Commands on the same connection id run in the order they arrived (an OleDbConnection runs one
// command at a time), while commands on different ids run concurrently. Every request/response
// carries a `requestId` for out-of-order correlation.
//
// stdin/stdout are read and written as UTF-8 explicitly: the console code page (often an OEM one on
// Windows) would otherwise garble non-ASCII characters of SQL queries and connection strings.
const long MaxSafeInteger = 9_007_199_254_740_991; // Number.MAX_SAFE_INTEGER on the JavaScript side
// The longest response sent, in characters: a JavaScript string cannot hold much more (about 512 million), and the caller
// needs several times that memory to parse it
const int MaxResponseLength = 256_000_000;
// Added to the length of a result for each of its values and rows: short values take far more memory than their text, here and
// in the caller
const int ValueCost = 8;
const int RowCost = 32;
// How long the commands still running may take to end once stdin is closed
const int DrainTimeoutMs = 30_000;

// A command blocks its thread for as long as the provider takes to answer. Past its minimum, the thread pool only adds
// about one thread per second: with one thread per CPU (the default), the queries of a few slow connections would hold back
// the ones of all the others.
ThreadPool.GetMinThreads(out var minWorkerThreads, out var minCompletionPortThreads);
ThreadPool.SetMinThreads(Math.Max(minWorkerThreads, 64), minCompletionPortThreads);

var connections = new ConcurrentDictionary<string, OleDbConnection>();
// The literals of each open connection, read along with its opening (see OpenConnection)
var literalsByConnection = new ConditionalWeakTable<OleDbConnection, Dictionary<string, string>>();
var lastOperationByConnection = new ConcurrentDictionary<string, Task>();
var stdoutLock = new object();
var utf8 = new UTF8Encoding(false);
using var stdin = new StreamReader(Console.OpenStandardInput(), utf8);
using var stdout = new StreamWriter(Console.OpenStandardOutput(), utf8);

string? line;
while ((line = stdin.ReadLine()) != null)
{
    if (line.Length == 0)
    {
        continue;
    }
    ScheduleLine(line);
}

// Drain everything currently chained per connection before actually exiting — a short-lived piped
// run could otherwise hit stdin EOF and return before its own dispatched work executed. A provider
// may never return, though: past the time limit the process kills itself, or it would outlive the
// application that started it.
var drain = Task.WhenAll(lastOperationByConnection.Values.ToArray()).ContinueWith(_ =>
{
    foreach (var connection in connections.Values)
    {
        connection.Dispose();
    }
}, TaskScheduler.Default);
if (await Task.WhenAny(drain, Task.Delay(DrainTimeoutMs)) != drain)
{
    Process.GetCurrentProcess().Kill();
}
return 0;

void ScheduleLine(string rawLine)
{
    JsonObject request;
    string? requestId;
    string id;
    try
    {
        request = JsonNode.Parse(rawLine)!.AsObject();
        requestId = request["requestId"]?.GetValue<string>();
        id = request["id"]?.GetValue<string>() ?? "";
    }
    catch (Exception ex)
    {
        WriteResponse(Failure(ex), null);
        return;
    }

    // Only the thread reading stdin adds operations
    var previous = lastOperationByConnection.TryGetValue(id, out var last) ? last : Task.CompletedTask;
    var operation = previous.ContinueWith(_ => ProcessRequest(request, requestId), TaskScheduler.Default);
    lastOperationByConnection[id] = operation;
    // Forgotten once done, unless another command follows it: connection ids are never reused
    operation.ContinueWith(
        done => lastOperationByConnection.TryRemove(new KeyValuePair<string, Task>(id, done)),
        TaskScheduler.Default
    );
}

void ProcessRequest(JsonObject request, string? requestId)
{
    JsonObject response;
    try
    {
        var command = request["command"]?.GetValue<string>();
        var id = request["id"]?.GetValue<string>() ?? "";
        response = command switch
        {
            "connect" => HandleConnect(id, request),
            "query" => HandleQuery(id, request),
            "schema" => HandleSchema(id, request),
            "disconnect" => HandleDisconnect(id),
            _ => new JsonObject { ["error"] = $"Unknown command '{command}'" }
        };
    }
    catch (Exception ex)
    {
        response = Failure(ex);
    }
    WriteResponse(response, requestId);
}

void WriteResponse(JsonObject response, string? requestId)
{
    string json;
    try
    {
        json = Serialize(response, requestId);
        if (json.Length > MaxResponseLength)
        {
            json = Serialize(Failure(ResultTooLarge()), requestId);
        }
    }
    catch (Exception ex)
    {
        // Always answered: the caller would otherwise wait for this response forever
        json = Serialize(Failure(ex), requestId);
    }
    lock (stdoutLock)
    {
        stdout.WriteLine(json);
        stdout.Flush();
    }
}

// The default encoder escapes every non-ASCII character, so each response stays on one ASCII line.
static string Serialize(JsonObject response, string? requestId)
{
    if (requestId != null)
    {
        response["requestId"] = requestId;
    }
    return response.ToJsonString();
}

// OLE DB errors and the helper's own carry a meaningful message on their own (the provider's error
// text); anything else is prefixed with its type, which usually tells more than its message alone.
// `abandoned` tells the caller that a call is still running in this process, which it can only end
// by stopping it.
JsonObject Failure(Exception ex)
{
    var message = ex is OleDbException or HelperException ? ex.Message : $"{ex.GetType().Name}: {ex.Message}";
    var response = new JsonObject { ["error"] = message };
    if (ex is HelperException { Abandoned: true })
    {
        response["abandoned"] = true;
    }
    return response;
}

static HelperException ResultTooLarge() => new($"The result is larger than {MaxResponseLength / 1_000_000} MB: query less data at once");

// Idempotent: an open connection is kept as is. A connection that is no longer open (a network
// failure closed it) is dropped and opened again from the new connection string. A connection that
// fails to open is never kept, so the next attempt starts from scratch.
JsonObject HandleConnect(string id, JsonObject request)
{
    var connectionString = request["connectionString"]!.GetValue<string>();
    var connectionTimeout = GetOptionalMilliseconds(request, "connectionTimeout");

    if (connections.TryGetValue(id, out var existing))
    {
        if (existing.State == ConnectionState.Open)
        {
            return Connected(existing);
        }
        connections.TryRemove(id, out _);
        existing.Dispose();
    }

    var connection = OpenConnection(connectionString, connectionTimeout);
    connections[id] = connection;
    return Connected(connection);
}

// OleDbConnection.ConnectionTimeout is read-only and provider-specific (a `Connect Timeout` keyword
// that not every provider honours), so the timeout is enforced here: on expiry the caller gets an
// error right away, and the connection is disposed whenever the provider gives up on its own. The
// literals of the provider are read within the same timeout, a provider being free to fetch them
// from the server.
OleDbConnection OpenConnection(string connectionString, int timeoutMs)
{
    var connection = new OleDbConnection(connectionString);
    var open = Task.Run(() =>
    {
        connection.Open();
        literalsByConnection.AddOrUpdate(connection, ReadLiterals(connection));
    });
    try
    {
        if (timeoutMs > 0 && !open.Wait(timeoutMs))
        {
            open.ContinueWith(_ => connection.Dispose(), TaskScheduler.Default);
            throw new HelperException($"Connection timed out after {timeoutMs} ms", abandoned: true);
        }
        open.Wait();
        return connection;
    }
    catch (AggregateException ex)
    {
        connection.Dispose();
        ExceptionDispatchInfo.Capture(ex.InnerException ?? ex).Throw();
        throw; // unreachable
    }
}

// Provider, data source, database and server version of an open connection, for a connection test,
// and how the provider writes identifiers in SQL: their quote characters, and the separators of a
// schema or catalog name from a table name. The server version and the literals are not available
// from every provider: they are then empty.
JsonObject Connected(OleDbConnection connection)
{
    string serverVersion;
    try
    {
        serverVersion = connection.ServerVersion;
    }
    catch (Exception)
    {
        serverVersion = "";
    }
    if (!literalsByConnection.TryGetValue(connection, out var literals))
    {
        literals = new Dictionary<string, string>();
    }
    return new JsonObject
    {
        ["ok"] = true,
        ["info"] = new JsonObject
        {
            ["provider"] = connection.Provider,
            ["dataSource"] = connection.DataSource,
            ["database"] = connection.Database,
            ["serverVersion"] = serverVersion,
            ["quotePrefix"] = literals.GetValueOrDefault("Quote_Prefix", ""),
            ["quoteSuffix"] = literals.GetValueOrDefault("Quote_Suffix", ""),
            ["schemaSeparator"] = literals.GetValueOrDefault("Schema_Separator", ""),
            ["catalogSeparator"] = literals.GetValueOrDefault("Catalog_Separator", "")
        }
    };
}

// The literals the provider reports (IDBInfo), by name: Quote_Prefix, Schema_Separator...
static Dictionary<string, string> ReadLiterals(OleDbConnection connection)
{
    var literals = new Dictionary<string, string>();
    try
    {
        foreach (DataRow row in connection.GetOleDbSchemaTable(OleDbSchemaGuid.DbInfoLiterals, null)!.Rows)
        {
            if (row["LiteralName"] is string name && row["LiteralValue"] is string value)
            {
                literals[name] = value;
            }
        }
    }
    catch (Exception)
    {
        // Not every provider reports its literals
    }
    return literals;
}

// Reads a schema rowset (the tables, the columns or the primary keys of the database), filtered by
// its restrictions (catalog, schema, table... - null for none), and returns it as a query result:
// its columns and its rows. A provider that does not support the rowset fails with its own message.
//
// The provider cannot be cancelled while it reads a schema rowset: on timeout, the connection is
// dropped (its next commands fail with "Not connected") and disposed once the provider gives up.
JsonObject HandleSchema(string id, JsonObject request)
{
    if (!connections.TryGetValue(id, out var connection))
    {
        return new JsonObject { ["error"] = "Not connected" };
    }
    var rowset = request["rowset"]?.GetValue<string>();
    Guid schema;
    switch (rowset)
    {
        case "tables":
            schema = OleDbSchemaGuid.Tables;
            break;
        case "columns":
            schema = OleDbSchemaGuid.Columns;
            break;
        case "primaryKeys":
            schema = OleDbSchemaGuid.Primary_Keys;
            break;
        default:
            return new JsonObject { ["error"] = $"Unknown schema rowset '{rowset}'" };
    }
    var restrictions = request["restrictions"] is JsonArray array
        ? array.Select(node => (object?)node?.GetValue<string>()).ToArray()
        : null;
    var timeoutMs = GetOptionalMilliseconds(request, "timeout");

    var read = Task.Run(() => connection.GetOleDbSchemaTable(schema, restrictions));
    DataTable table;
    try
    {
        if (timeoutMs > 0 && !read.Wait(timeoutMs))
        {
            connections.TryRemove(new KeyValuePair<string, OleDbConnection>(id, connection));
            read.ContinueWith(_ => connection.Dispose(), TaskScheduler.Default);
            throw new HelperException($"Schema request timed out after {timeoutMs} ms", abandoned: true);
        }
        table = read.Result ?? new DataTable();
    }
    catch (AggregateException ex)
    {
        ExceptionDispatchInfo.Capture(ex.InnerException ?? ex).Throw();
        throw; // unreachable
    }

    var columns = new JsonArray();
    foreach (DataColumn column in table.Columns)
    {
        columns.Add(new JsonObject
        {
            ["name"] = column.ColumnName,
            ["type"] = ColumnType(column.DataType),
            ["dataTypeName"] = column.DataType.Name
        });
    }
    var rows = new JsonArray();
    foreach (DataRow dataRow in table.Rows)
    {
        var row = new JsonArray();
        foreach (var value in dataRow.ItemArray)
        {
            row.Add(ToJson(value));
        }
        rows.Add(row);
    }
    return new JsonObject { ["columns"] = columns, ["rows"] = rows };
}

// Runs the SQL text and returns the first result set: its columns (name, type category, provider
// type name) and its rows as arrays of JSON values, in column order. A statement returning no result
// set gives no column and no row.
//
// The timeout is enforced twice: OleDbCommand.CommandTimeout (in seconds, applied by the provider
// when it supports it) and a cancellation of the command after `timeout` ms, also checked between
// rows while reading a large result set. Without timeout, CommandTimeout is 0 (no limit): its default
// is 30 seconds.
//
// The reading stops as soon as the result is too large, before it fills the memory: each value and
// each row counts for a fixed cost on top of its text (see ValueCost).
JsonObject HandleQuery(string id, JsonObject request)
{
    if (!connections.TryGetValue(id, out var connection))
    {
        return new JsonObject { ["error"] = "Not connected" };
    }
    var sql = request["sql"]!.GetValue<string>();
    var timeoutMs = GetOptionalMilliseconds(request, "timeout");

    using var command = new OleDbCommand(sql, connection);
    using var cancellation = new CancellationTokenSource();
    command.CommandTimeout = (int)Math.Ceiling(timeoutMs / 1000.0);
    if (timeoutMs > 0)
    {
        cancellation.CancelAfter(timeoutMs);
    }
    using var registration = cancellation.Token.Register(() =>
    {
        try
        {
            command.Cancel();
        }
        catch (Exception)
        {
            // Best-effort: the provider may not support cancellation
        }
    });

    try
    {
        using var reader = command.ExecuteReader();
        var columns = new JsonArray();
        for (var ordinal = 0; ordinal < reader.FieldCount; ordinal++)
        {
            var name = reader.GetName(ordinal);
            columns.Add(new JsonObject
            {
                // Unnamed columns (`SELECT COUNT(*)` with some providers) are named by their position
                ["name"] = string.IsNullOrEmpty(name) ? $"Column{ordinal + 1}" : name,
                ["type"] = ColumnType(reader.GetFieldType(ordinal)),
                ["dataTypeName"] = reader.GetDataTypeName(ordinal)
            });
        }

        var rows = new JsonArray();
        long length = 0;
        while (reader.Read())
        {
            cancellation.Token.ThrowIfCancellationRequested();
            var row = new JsonArray();
            for (var ordinal = 0; ordinal < reader.FieldCount; ordinal++)
            {
                var value = ReadValue(reader, ordinal);
                length += (value?.ToJsonString().Length ?? 4) + ValueCost;
                row.Add(value);
            }
            rows.Add(row);
            length += RowCost;
            if (length > MaxResponseLength)
            {
                throw ResultTooLarge();
            }
        }
        // Once the command is cancelled, Read() returns false rather than throwing: the rows read so far are not the whole result
        cancellation.Token.ThrowIfCancellationRequested();
        return new JsonObject { ["columns"] = columns, ["rows"] = rows };
    }
    catch (Exception) when (cancellation.IsCancellationRequested)
    {
        throw new HelperException($"Query timed out after {timeoutMs} ms");
    }
}

// A value the provider cannot convert to a .NET type is returned as null rather than failing the
// whole query, as the OIBus Agent did. System.Data.OleDb reports an overflow or a sign mismatch with an
// InvalidOperationException, and a date out of the range of DateTime with an ArgumentException.
JsonNode? ReadValue(OleDbDataReader reader, int ordinal)
{
    try
    {
        return reader.IsDBNull(ordinal) ? null : ToJson(reader.GetValue(ordinal));
    }
    catch (Exception ex) when (ex is InvalidCastException or OverflowException or FormatException or NotSupportedException
        or InvalidOperationException or ArgumentException)
    {
        return null;
    }
}

JsonObject HandleDisconnect(string id)
{
    if (connections.TryRemove(id, out var connection))
    {
        connection.Dispose();
    }
    return new JsonObject { ["ok"] = true };
}

static int GetOptionalMilliseconds(JsonObject request, string key)
{
    var node = request[key];
    return node == null ? 0 : (int)Math.Max(0, Math.Min(int.MaxValue, node.GetValue<double>()));
}

static string ColumnType(Type type)
{
    if (type == typeof(DateTimeOffset))
    {
        return "datetimeoffset";
    }
    if (type == typeof(byte[]))
    {
        return "binary";
    }
    return Type.GetTypeCode(type) switch
    {
        TypeCode.String or TypeCode.Char => "string",
        TypeCode.Boolean => "boolean",
        TypeCode.SByte or TypeCode.Byte or TypeCode.Int16 or TypeCode.UInt16 or TypeCode.Int32 or TypeCode.UInt32
            or TypeCode.Int64 or TypeCode.UInt64 or TypeCode.Single or TypeCode.Double or TypeCode.Decimal => "number",
        TypeCode.DateTime => "datetime",
        _ => "other"
    };
}

// JSON representation of a column value:
// - numbers as JSON numbers, except 64-bit integers and decimals beyond JavaScript's safe range and
//   non-finite floating-point values, sent as strings so that no digit of an identifier is silently
//   lost. JavaScript rounds the last decimal places of the other decimals: sending those as strings
//   would mix both types in a column of averages;
// - DateTime as an ISO 8601 string with milliseconds, without offset (OLE DB timestamps carry no
//   time zone: interpreting them is the caller's job), DateTimeOffset with its offset;
// - binary data in base64, anything else as its invariant-culture string.
static JsonNode? ToJson(object? value)
{
    var invariant = CultureInfo.InvariantCulture;
    return value switch
    {
        null or DBNull => null,
        string text => JsonValue.Create(text),
        bool boolean => JsonValue.Create(boolean),
        sbyte or byte or short or ushort or int or uint => JsonValue.Create(Convert.ToInt64(value, invariant)),
        long number => number >= -MaxSafeInteger && number <= MaxSafeInteger
            ? JsonValue.Create(number)
            : JsonValue.Create(number.ToString(invariant)),
        ulong number => number <= MaxSafeInteger ? JsonValue.Create(number) : JsonValue.Create(number.ToString(invariant)),
        float number => float.IsFinite(number) ? JsonValue.Create(number) : JsonValue.Create(number.ToString(invariant)),
        double number => double.IsFinite(number) ? JsonValue.Create(number) : JsonValue.Create(number.ToString(invariant)),
        decimal number => Math.Abs(number) <= MaxSafeInteger ? JsonValue.Create(number) : JsonValue.Create(number.ToString(invariant)),
        DateTime dateTime => JsonValue.Create(dateTime.ToString(
            dateTime.Kind switch
            {
                DateTimeKind.Utc => "yyyy-MM-dd'T'HH:mm:ss.fff'Z'",
                DateTimeKind.Local => "yyyy-MM-dd'T'HH:mm:ss.fffzzz",
                _ => "yyyy-MM-dd'T'HH:mm:ss.fff"
            },
            invariant
        )),
        DateTimeOffset dateTimeOffset => JsonValue.Create(dateTimeOffset.ToString("yyyy-MM-dd'T'HH:mm:ss.fffzzz", invariant)),
        TimeSpan timeSpan => JsonValue.Create(timeSpan.ToString("c", invariant)),
        byte[] bytes => JsonValue.Create(Convert.ToBase64String(bytes)),
        _ => JsonValue.Create(Convert.ToString(value, invariant))
    };
}

// An error of the helper itself. Abandoned: it gave up on a call to the provider, which is still running.
sealed class HelperException(string message, bool abandoned = false) : Exception(message)
{
    public bool Abandoned { get; } = abandoned;
}
