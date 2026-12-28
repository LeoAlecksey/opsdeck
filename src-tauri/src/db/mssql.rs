use super::*;
use tiberius::{AuthMethod, Client, ColumnData, Config, EncryptionLevel, QueryItem, Row};
use tokio_util::compat::TokioAsyncWriteCompatExt;

fn cell(row: &Row, i: usize, data: &ColumnData<'_>) -> Option<String> {
    use ColumnData::*;
    match data {
        U8(v) => v.map(|x| x.to_string()),
        I16(v) => v.map(|x| x.to_string()),
        I32(v) => v.map(|x| x.to_string()),
        I64(v) => v.map(|x| x.to_string()),
        F32(v) => v.map(|x| x.to_string()),
        F64(v) => v.map(|x| x.to_string()),
        Bit(v) => v.map(|x| x.to_string()),
        String(v) => v.as_deref().map(str::to_owned),
        Guid(v) => v.map(|x| x.to_string()),
        Binary(v) => v.as_ref().map(|x| format!("0x{}", hex::encode(x))),
        Numeric(v) => v.map(|x| x.to_string()),
        Xml(v) => v.as_ref().map(|x| x.to_string()),
        DateTime(_) | SmallDateTime(_) | DateTime2(_) => row
            .get::<chrono::NaiveDateTime, _>(i)
            .map(|x| x.to_string()),
        Date(_) => row.get::<chrono::NaiveDate, _>(i).map(|x| x.to_string()),
        Time(_) => row.get::<chrono::NaiveTime, _>(i).map(|x| x.to_string()),
        DateTimeOffset(_) => row
            .get::<chrono::DateTime<chrono::FixedOffset>, _>(i)
            .map(|x| x.to_rfc3339()),
    }
}

// T-SQL allows a second statement without a semicolon. Reject write keywords anywhere,
// including in CTEs. Only server permissions provide a security boundary.
fn read_only(q: &str) -> bool {
    let upper = q.trim().trim_end_matches(';').to_ascii_uppercase();
    let mut words = upper
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|s| !s.is_empty());
    matches!(words.next(), Some("SELECT" | "WITH"))
        && !upper.contains(';')
        && !words.any(|w| {
            matches!(
                w,
                "INTO"
                    | "INSERT"
                    | "UPDATE"
                    | "DELETE"
                    | "MERGE"
                    | "EXEC"
                    | "EXECUTE"
                    | "DROP"
                    | "CREATE"
                    | "ALTER"
                    | "TRUNCATE"
                    | "GRANT"
                    | "DENY"
                    | "REVOKE"
                    | "BACKUP"
                    | "RESTORE"
                    | "DBCC"
                    | "KILL"
                    | "BULK"
                    | "NEXT"
                    | "OPENROWSET"
                    | "OPENQUERY"
                    | "OPENDATASOURCE"
                    | "ENABLE"
                    | "DISABLE"
                    | "SHUTDOWN"
                    | "SEND"
                    | "RECEIVE"
                    | "RECONFIGURE"
            )
        })
}

pub(super) async fn query(c: &Ctx<'_>, q: &str, db: Option<&str>) -> Result<QueryResult, String> {
    if c.p.readonly && !read_only(q) {
        return Err("MSSQL: только один запрос SELECT".into());
    }
    execute(c, q, db).await
}

async fn execute(c: &Ctx<'_>, q: &str, db: Option<&str>) -> Result<QueryResult, String> {
    let mut cfg = Config::new();
    cfg.host(&c.p.host);
    cfg.port(c.p.port);
    cfg.authentication(AuthMethod::sql_server(&c.user, &c.pass));
    let name = db.unwrap_or(&c.p.database);
    if !name.is_empty() {
        cfg.database(name);
    }
    match c.p.tls.as_str() {
        "off" => cfg.encryption(EncryptionLevel::NotSupported),
        "require" => cfg.trust_cert(),
        "verify" if !c.p.ca_file.is_empty() => cfg.trust_cert_ca(&c.p.ca_file),
        _ => {}
    }
    let tcp = tokio::net::TcpStream::connect((c.p.host.as_str(), c.p.port))
        .await
        .map_err(err)?;
    tcp.set_nodelay(true).map_err(err)?;
    let mut client = Client::connect(cfg, tcp.compat_write())
        .await
        .map_err(err)?;
    let mut stream = client.simple_query(q).await.map_err(err)?;
    let mut result = QueryResult::default();
    while let Some(item) = stream.next().await {
        match item.map_err(err)? {
            QueryItem::Metadata(m) => {
                result = QueryResult::default();
                result.columns = m
                    .columns()
                    .iter()
                    .map(|col| col.name().to_owned())
                    .collect();
            }
            QueryItem::Row(row) if result.rows.len() < MAX_ROWS => {
                result.rows.push(
                    row.cells()
                        .enumerate()
                        .map(|(i, (_, v))| cell(&row, i, v))
                        .collect(),
                );
            }
            QueryItem::Row(_) => result.truncated = true,
        }
    }
    Ok(result)
}

fn ident(name: &str) -> String {
    format!("[{}]", name.replace(']', "]]"))
}

pub(super) async fn tree(c: &Ctx<'_>, path: &[String]) -> Result<Vec<Node>, String> {
    let q = match path {
        [] => "SELECT name FROM sys.databases WHERE HAS_DBACCESS(name)=1 ORDER BY name".into(),
        [_] => "SELECT DISTINCT TABLE_SCHEMA FROM INFORMATION_SCHEMA.TABLES ORDER BY 1".into(),
        [_, schema] => format!("SELECT TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA=N{} ORDER BY 1", sql_lit(schema)),
        [_, schema, table] => format!("SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=N{} AND TABLE_NAME=N{} ORDER BY ORDINAL_POSITION", sql_lit(schema), sql_lit(table)),
        _ => return Ok(vec![]),
    };
    let r = execute(c, &q, path.first().map(String::as_str)).await?;
    Ok(r.rows
        .into_iter()
        .filter_map(|row| {
            let name = row.first()?.as_ref()?;
            let detail = row.get(1).and_then(Option::as_deref).unwrap_or_default();
            Some(match path {
                [] => node(name, "database", "", false, None),
                [_] => node(name, "schema", "", false, None),
                [db, schema] => node(
                    name,
                    if detail == "VIEW" { "view" } else { "table" },
                    "",
                    false,
                    Some(format!(
                        "SELECT TOP (100) * FROM {}.{}.{};",
                        ident(db),
                        ident(schema),
                        ident(name)
                    )),
                ),
                _ => node(name, "column", detail, true, None),
            })
        })
        .collect())
}

#[test]
fn guards_and_identifiers() {
    assert!(read_only("SELECT TOP (10) * FROM [dbo].[items];"));
    for q in [
        "SELECT 1 DELETE FROM t",
        "SELECT * INTO t FROM x",
        "WITH x AS (SELECT 1) UPDATE t SET a=2",
        "SELECT 1;EXEC p",
    ] {
        assert!(!read_only(q));
    }
    assert_eq!(ident("a]b"), "[a]]b]");
}
