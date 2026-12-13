//! Optional native Rust backend. Binds to loopback and reads a fixed Shellnet upstream.
use avm_shellnet_explorer::decode_account;
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

const READER: &str = "https://shellnet.ackinacki.org";
fn valid_address(value: &str) -> bool {
    value.len() == 129
        && value.as_bytes()[64] == b':'
        && value
            .bytes()
            .enumerate()
            .all(|(i, c)| i == 64 || c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn parameter<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query
        .split('&')
        .filter_map(|p| p.split_once('='))
        .find(|(k, _)| *k == key)
        .map(|(_, v)| v)
}
fn upstream(url: &str, body: Option<Value>) -> Result<(u16, Value), String> {
    let mut command = Command::new("curl");
    command.args([
        "--disable",
        "--globoff",
        "--silent",
        "--show-error",
        "--max-time",
        "20",
        "--max-filesize",
        "16000000",
        "--write-out",
        "\n%{http_code}",
        url,
    ]);
    if let Some(body) = body {
        command.args([
            "--header",
            "Content-Type: application/json",
            "--data-binary",
            &body.to_string(),
        ]);
    }
    let output = command.output().map_err(|_| "curl is required on PATH")?;
    if !output.status.success() {
        return Err("Block Manager connection failed".into());
    }
    let text = String::from_utf8(output.stdout).map_err(|_| "invalid upstream text")?;
    let (body, status) = text.rsplit_once('\n').ok_or("invalid HTTP result")?;
    let status = status.parse::<u16>().map_err(|_| "invalid HTTP status")?;
    if status == 404 {
        return Ok((
            404,
            json!({"error":"No account returned by the Block Manager for this address."}),
        ));
    }
    if status != 200 {
        return Err(format!("Block Manager returned HTTP {status}"));
    }
    Ok((
        status,
        serde_json::from_str(body).map_err(|_| "unreadable Block Manager response")?,
    ))
}
fn api(path: &str, query: &str) -> Result<(u16, Value), String> {
    let address = parameter(query, "address")
        .unwrap_or("")
        .replace("%3A", ":")
        .replace("%3a", ":");
    let fetched = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    match path {
        "/api/account" => {
            if !valid_address(&address) {
                return Ok((
                    400,
                    json!({"error":"Use dapp_id:account_id, with 64 hex digits each."}),
                ));
            }
            let (d, a) = address.split_once(':').unwrap();
            let (status, mut body) = upstream(
                &format!("{READER}/v2/account?account_id={a}&dapp_id={d}"),
                None,
            )?;
            if status != 200 {
                return Ok((status, body));
            }
            let decoded = decode_account(&body)?;
            if decoded["account_id"] != a {
                return Err("Block Manager returned a different account ID".into());
            }
            body["decoded"] = decoded;
            body["fetched_at"] = json!(fetched);
            Ok((200, body))
        }
        "/api/events" => {
            if !address.is_empty() && !valid_address(&address) {
                return Ok((400, json!({"error":"Invalid account address"})));
            }
            let mut filters = vec!["last: 50".to_string()];
            if !address.is_empty() {
                let (d, a) = address.split_once(':').unwrap();
                filters.push(format!(
                    "src_dapp_id: {}, src_account: {}",
                    json!(d),
                    json!(a)
                ));
            }
            if let Some(cursor) = parameter(query, "before") {
                if cursor.is_empty()
                    || cursor.len() > 512
                    || !cursor
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_:-".contains(&c))
                {
                    return Ok((400, json!({"error":"Invalid event cursor"})));
                }
                filters.push(format!("before: {}", json!(cursor)));
            }
            let query = format!(
                "{{ blockchain {{ avm_events({}) {{ pageInfo {{ hasPreviousPage startCursor }} edges {{ node {{ chain_order block_id tx_hash time seq kind event_name event_class src_dapp_id src_account topics fields {{ name type value }} }} }} }} }} }}",
                filters.join(", ")
            );
            let (_, body) = upstream(&format!("{READER}/graphql"), Some(json!({"query":query})))?;
            if body.get("errors").is_some() {
                return Err("Block Manager GraphQL returned errors".into());
            }
            let mut events = body
                .pointer("/data/blockchain/avm_events")
                .cloned()
                .ok_or("missing AVM events")?;
            if !events["edges"].is_array() {
                return Err("unexpected AVM event response".into());
            }
            events["fetched_at"] = json!(fetched);
            events["source"] = json!(format!("{READER}/graphql"));
            Ok((200, events))
        }
        _ => Ok((404, json!({"error":"Unknown API route"}))),
    }
}
fn respond(request: Request) {
    if request.method() != &Method::Get {
        let _ = request
            .respond(Response::from_string("Method not allowed").with_status_code(StatusCode(405)));
        return;
    }
    let (path, query) = request.url().split_once('?').unwrap_or((request.url(), ""));
    let (status, content_type, body) = if path.starts_with("/api/") {
        let (status, body) = api(path, query).unwrap_or_else(|error| (502, json!({"error":error})));
        (status, "application/json", body.to_string().into_bytes())
    } else {
        let (file, kind) = match path {
            "/" => ("index.html", "text/html"),
            "/app.js" => ("app.js", "text/javascript"),
            "/snapshot.js" => ("snapshot.js", "text/javascript"),
            "/style.css" => ("style.css", "text/css"),
            "/decoder.wasm" => ("decoder.wasm", "application/wasm"),
            _ => ("", "text/plain"),
        };
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../build/public");
        match std::fs::read(root.join(file)) {
            Ok(data) => (200, kind, data),
            Err(_) => (
                404,
                "text/plain",
                b"Asset missing. Run npm run build first.".to_vec(),
            ),
        }
    };
    let response = Response::from_data(body)
        .with_status_code(StatusCode(status))
        .with_header(Header::from_bytes("Content-Type", content_type).unwrap())
        .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap())
        .with_header(Header::from_bytes("X-Content-Type-Options", "nosniff").unwrap());
    let _ = request.respond(response);
}
fn main() {
    let port = std::env::var("PORT")
        .unwrap_or_else(|_| "8080".into())
        .parse::<u16>()
        .expect("PORT must be a valid port");
    let server = Server::http(("127.0.0.1", port)).expect("cannot bind explorer server");
    println!("AVM Shellnet Explorer http://127.0.0.1:{port}");
    for request in server.incoming_requests() {
        std::thread::spawn(move || respond(request));
    }
}
