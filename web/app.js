import { makeSnapshot } from "./snapshot.js";

const $ = (selector) => document.querySelector(selector);
const seeds = __SEEDS__;
const contexts = new Map();
const accounts = new Map(
  seeds.map((seed) => [seed.address, { ...seed, loading: true }]),
);
let wasm;
let activeAddress = "";
let activeView = "accounts";
let nameFilter = "";
let accountFilter = "";
let eventCounter = 0;
const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const short = (value) =>
  value ? value.slice(0, 8) + "…" + value.slice(-6) : "—";
const number = (value) =>
  String(value ?? "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const date = (value) =>
  value
    ? new Date(typeof value === "number" ? value * 1000 : value).toLocaleString(
        undefined,
        {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        },
      )
    : "—";
const context = (address) => {
  if (!contexts.has(address))
    contexts.set(address, {
      events: [],
      pagesLoaded: 0,
      loading: false,
      loaded: false,
      hasPrevious: false,
      cursor: null,
      error: null,
      fetchedAt: null,
    });
  return contexts.get(address);
};
const currentContext = () =>
  context(activeView === "account" ? activeAddress : "");
const accountURL = (address) => "#/account/" + address;
function normalize(input) {
  const value = input.trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(value)) return value + ":" + value;
  if (/^[0-9a-f]{64}:[0-9a-f]{64}$/.test(value)) return value;
  throw new Error(
    "Enter a 64-digit hex account ID, or a full dapp_id:account_id address.",
  );
}
function labelFor(address) {
  const row = accounts.get(address);
  return row?.label || "AVM account";
}
function inferLabel(events) {
  const names = events.map((e) => e.event_name);
  if (names.includes("wallet.setup")) return "Wallet · setup observed";
  if (names.some((n) => n.startsWith("wallet.")))
    return "Wallet · events observed";
  if (names.some((n) => n.startsWith("event_ring.")))
    return "Event ring · observed";
  return "AVM account";
}
function discover(events) {
  for (const event of events) {
    const address = event.src_dapp_id + ":" + event.src_account;
    if (!accounts.has(address))
      accounts.set(address, {
        address,
        loading: true,
        source: "Discovered in events",
      });
    const row = accounts.get(address);
    if (!row.latest || event.time > row.latest) row.latest = event.time;
  }
  for (const row of accounts.values()) {
    if (!row.label)
      row.label = inferLabel(
        events.filter(
          (e) => e.src_dapp_id + ":" + e.src_account === row.address,
        ),
      );
  }
}
async function request(path) {
  const response = await fetch(path, { cache: "no-store" });
  let json;
  try {
    json = await response.json();
  } catch {
    throw new Error("The server returned an unreadable response.");
  }
  if (!response.ok)
    throw new Error(json.error || `Request failed (${response.status}).`);
  return json;
}
async function loadWasm() {
  const response = await fetch("/decoder.wasm");
  if (!response.ok)
    throw new Error("Rust account decoder could not be loaded.");
  const result = await WebAssembly.instantiate(
    await response.arrayBuffer(),
    {},
  );
  return result.instance.exports;
}
function decodeAccount(response, address) {
  const input = new TextEncoder().encode(JSON.stringify(response));
  const ptr = wasm.allocate(input.length);
  let outPtr = 0,
    outLen = 0;
  try {
    new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
    const result = wasm.decode(ptr, input.length);
    outPtr = Number(result >> 32n);
    outLen = Number(result & 0xffffffffn);
    const json = JSON.parse(
      new TextDecoder().decode(
        new Uint8Array(wasm.memory.buffer, outPtr, outLen),
      ),
    );
    if (json.error) throw new Error(json.error);
    if (json.ok.account_id !== address.split(":")[1])
      throw new Error("Block Manager returned a different account ID.");
    return json.ok;
  } finally {
    wasm.release(ptr, input.length);
    if (outPtr) wasm.release(outPtr, outLen);
  }
}
async function loadAccount(address, force = false) {
  const row = accounts.get(address) || {
    address,
    label: "AVM account",
    source: "Address search",
  };
  accounts.set(address, row);
  if (row.inFlight || (!force && row.data)) return;
  row.inFlight = true;
  row.loading = true;
  row.error = null;
  try {
    if (!wasm) wasm = await wasmReady;
    const response = await request(
      "/api/account?address=" + encodeURIComponent(address),
    );
    row.data = decodeAccount(response, address);
    row.fetchedAt = response.fetched_at;
  } catch (error) {
    row.error = error.message;
    row.data = null;
  } finally {
    row.loading = false;
    row.inFlight = false;
    render();
  }
}
async function loadAccounts(force = false) {
  const pending = [...accounts.keys()];
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < pending.length) {
        const address = pending[next++];
        await loadAccount(address, force);
      }
    }),
  );
  render();
}
async function loadEvents(address = "", older = false) {
  const c = context(address);
  if (c.loading) return;
  c.loading = true;
  c.error = null;
  render();
  const previousCursor = c.cursor;
  try {
    const params = new URLSearchParams();
    if (address) params.set("address", address);
    if (older && c.cursor) params.set("before", c.cursor);
    const response = await request("/api/events?" + params);
    const incoming = response.edges.map((edge) => edge.node);
    if (address && incoming.some((event) => event.src_dapp_id + ":" + event.src_account !== address))
      throw new Error("Block Manager returned an event outside the requested full address.");
    for (let i = 1; i < incoming.length; i++)
      if (incoming[i].chain_order <= incoming[i - 1].chain_order)
        throw new Error("Event page is out of chain order.");
    if (
      older &&
      response.pageInfo.hasPreviousPage &&
      response.pageInfo.startCursor === previousCursor
    )
      throw new Error("Block Manager pagination did not advance.");
    const merged = older ? [...incoming, ...c.events] : incoming;
    c.events = [
      ...new Map(merged.map((e) => [e.chain_order, e])).values(),
    ].sort((a, b) => a.chain_order.localeCompare(b.chain_order));
    c.hasPrevious = response.pageInfo.hasPreviousPage;
    c.cursor = response.pageInfo.startCursor;
    c.fetchedAt = response.fetched_at;
    c.pagesLoaded = older ? c.pagesLoaded + 1 : 1;
    c.loaded = true;
    discover(c.events);
    if (!address) loadAccounts();
  } catch (error) {
    c.error = error.message;
  } finally {
    c.loading = false;
    render();
  }
}
function stateBadge(row) {
  if (row?.loading) return '<span class="skeleton"></span>';
  if (row?.error)
    return (
      '<span class="status unknown" title="' +
      escape(row.error) +
      '">Read failed</span>'
    );
  const state = row?.data?.state || "Unread";
  return (
    '<span class="status ' +
    escape(state) +
    '">' +
    escape(state.replace("_", " ")) +
    "</span>"
  );
}
function stats() {
  const c = context("");
  const ready = [...accounts.values()].filter((a) => a.data);
  const codeCount = new Set(ready.map((a) => a.data.code_hash).filter(Boolean))
    .size;
  return (
    '<div class="stats">' +
    [
      [
        "Known accounts",
        accounts.size,
        "Loaded events + labeled accounts",
        "▦",
      ],
      [
        "Loaded events",
        c.loaded ? c.events.length : null,
        c.hasPrevious
          ? "Earlier events available"
          : "Returned by this Block Manager",
        "≋",
      ],
      [
        "Distinct code hashes",
        ready.length ? codeCount : null,
        ready.length + " of " + accounts.size + " account reads verified",
        "⌘",
      ],
    ]
      .map(
        ([label, value, note, icon]) =>
          '<div class="stat"><div class="stat-label">' +
          label +
          '<span class="stat-icon" aria-hidden="true">' +
          icon +
          '</span></div><div class="stat-value">' +
          (value === null
            ? '<span class="skeleton large"></span>'
            : number(value)) +
          '</div><div class="stat-note">' +
          escape(note) +
          "</div></div>",
      )
      .join("") +
    "</div>"
  );
}
function accountTable() {
  const rows = [...accounts.values()]
    .filter((a) =>
      (a.address + " " + a.label)
        .toLowerCase()
        .includes(accountFilter.toLowerCase()),
    )
    .sort((a, b) => (b.latest || 0) - (a.latest || 0));
  return (
    '<div class="toolbar"><h2>Discovered accounts <span class="muted">' +
    rows.length +
    '</span></h2><input aria-label="Filter accounts" id="account-filter" placeholder="Filter name or address" value="' +
    escape(accountFilter) +
    '"></div>' +
    '<div class="table-shell"><table><thead><tr><th>Account</th><th>State</th><th>SHELL · raw units</th><th>Code hash</th><th>Latest loaded event</th></tr></thead><tbody>' +
    rows
      .map(
        (row) =>
          '<tr><td><div class="cell-flex"><div class="account-type-icon">' +
          (row.label.includes("minter")
            ? "M"
            : row.label.includes("Wallet") || row.label.includes("wallet")
              ? "W"
              : row.label.includes("attestations")
                ? "A"
                : "C") +
          '</div><div><div class="account-name"><a href="' +
          accountURL(row.address) +
          '">' +
          escape(row.label) +
          '</a></div><a class="mono address-link" href="' +
          accountURL(row.address) +
          '" title="' +
          escape(row.address) +
          '">' +
          short(row.address.split(":")[1]) +
          "</a></div></div></td><td>" +
          stateBadge(row) +
          '</td><td class="balance">' +
          (row.loading
            ? '<span class="skeleton"></span>'
            : row.data
              ? number(row.data.balances["2"] || "0")
              : "—") +
          '</td><td class="mono muted">' +
          (row.loading
            ? '<span class="skeleton"></span>'
            : short(row.data?.code_hash)) +
          '</td><td class="nowrap muted">' +
          date(row.latest) +
          "</td></tr>",
      )
      .join("") +
    "</tbody></table>" +
    (rows.length ? "" : '<div class="empty">No matching accounts.</div>') +
    '</div><p class="coverage-note">Account states are read individually and verified with the Rust decoder. Labels identify documented accounts or observed event behavior.</p>'
  );
}
function eventTable(c, withFilter = true) {
  const rows = [...c.events]
    .reverse()
    .filter((e) =>
      (e.event_name + " " + e.src_account + " " + e.tx_hash)
        .toLowerCase()
        .includes(nameFilter.toLowerCase()),
    );
  const prefix = "event-" + ++eventCounter + "-";
  const table =
    '<div class="table-shell"><table><thead><tr><th>Event</th><th>Account</th><th>Block time</th><th>Kind</th><th>Transaction hash</th></tr></thead><tbody>' +
    rows
      .map(
        (e, i) =>
          '<tr><td><button class="event-button" data-expand="' +
          prefix +
          i +
          '" aria-expanded="false"><span class="event-name">' +
          escape(e.event_name) +
          '</span><span class="subline">View fields</span></button></td><td><a class="mono address-link" href="' +
          accountURL(e.src_dapp_id + ":" + e.src_account) +
          '">' +
          short(e.src_account) +
          '</a></td><td class="nowrap muted">' +
          date(e.time) +
          '</td><td><span class="tag">' +
          escape(e.kind) +
          '</span></td><td class="mono muted">' +
          short(e.tx_hash) +
          '</td></tr><tr class="event-fields" id="' +
          prefix +
          i +
          '" hidden><td colspan="5"><div class="fields-box">' +
          [
            ["Account", e.src_dapp_id + ":" + e.src_account],
            ["Transaction", e.tx_hash],
            ["Block", e.block_id],
            ["Chain order", e.chain_order],
            ["Event class", e.event_class],
            ["Block time", new Date(e.time * 1000).toISOString()],
            ...e.fields.map((f) => [f.name + " · " + f.type, f.value]),
          ]
            .map(
              ([key, value]) =>
                '<div class="field-row"><span>' +
                escape(key) +
                '</span><span class="mono">' +
                escape(value) +
                "</span></div>",
            )
            .join("") +
          "</div></td></tr>",
      )
      .join("") +
    "</tbody></table>" +
    (!rows.length
      ? '<div class="empty"><h3>' +
        (c.loading
          ? "Reading finalized events…"
          : c.error
            ? "Event read failed"
            : nameFilter
              ? "No matching events"
              : "No events returned") +
        "</h3><p>" +
        (c.loading
          ? "Waiting for the Block Manager."
          : c.error
            ? "Use Refresh data to try again."
            : "The current response contains no matching AVM events.") +
        "</p></div>"
      : "") +
    "</div>";
  return (
    (withFilter
      ? '<div class="toolbar"><h2>Finalized events <span class="muted">' +
        rows.length +
        '</span></h2><input aria-label="Filter events" id="event-filter" placeholder="Filter event or hash" value="' +
        escape(nameFilter) +
        '"></div>'
      : "") +
    table +
    pagination(c) +
    '<p class="coverage-note">Times use your local timezone. Transaction hashes identify AVM executions. A transaction detail API is outside this explorer’s current data source.</p>'
  );
}
function pagination(c) {
  return c.hasPrevious
    ? '<div class="load-row"><button id="load-older" class="button secondary" ' +
        (c.loading ? "disabled" : "") +
        ">" +
        (c.loading ? "Loading…" : "Load earlier events") +
        "</button></div>"
    : "";
}
function detail() {
  const row = accounts.get(activeAddress) || {};
  const d = row.data;
  const c = context(activeAddress);
  let content =
    '<a class="back-link" href="#/accounts">Back to accounts</a><div class="detail-top"><div><h2 class="detail-title">' +
    escape(row.label || "AVM account") +
    '</h2><div class="detail-id">' +
    escape(activeAddress) +
    '</div><span class="muted">' +
    escape(row.source || "Address search") +
    '</span></div><button class="button secondary" data-copy="' +
    escape(location.href) +
    '">Copy page link</button></div>';
  if (row.loading)
    content +=
      '<div class="detail-box"><span class="skeleton large"></span><p class="muted">Reading and verifying account bytes…</p></div>';
  else if (row.error)
    content += '<div class="error-banner">' + escape(row.error) + "</div>";
  else if (d)
    content +=
      '<div class="detail-box"><h3>Finalized account state</h3><div class="detail-grid">' +
      [
        ["Status", stateBadge(row)],
        [
          "SHELL balance · raw units",
          '<span class="amount-large">' +
            number(d.balances["2"] || "0") +
            "</span>",
        ],
        [
          "DApp ID",
          '<span class="mono">' + activeAddress.split(":")[0] + "</span>",
        ],
        ["Account ID", '<span class="mono">' + d.account_id + "</span>"],
        [
          "Code hash",
          '<span class="mono">' + escape(d.code_hash || "No code") + "</span>",
        ],
        [
          "Data hash · BLAKE3",
          '<span class="mono">' +
            d.data_hash +
            '</span><br><span class="verified">Verified by Rust decoder</span>',
        ],
        ["Data size", number(d.data_bytes) + " bytes"],
        ["Storage used", number(d.storage_bytes) + " bytes"],
        [
          "Last transaction logical time",
          '<span class="mono">' + escape(d.last_transaction_lt) + "</span>",
        ],
        ["Account read time", date(row.fetchedAt)],
        [
          "Other ECC balances",
          Object.entries(d.balances)
            .filter(([id]) => id !== "2")
            .map(
              ([id, amount]) =>
                '<span class="mono">' +
                (id === "1" ? "NACKL (ECC 1)" : "ECC " + escape(id)) +
                " · " +
                number(amount) +
                "</span>",
            )
            .join("<br>") || '<span class="muted">None returned</span>',
        ],
        [
          "Rent due",
          d.storage_due_payment === null
            ? "None recorded"
            : number(d.storage_due_payment) + " raw units",
        ],
      ]
        .map(
          ([key, value]) =>
            '<div class="detail-item"><div class="key">' +
            key +
            '</div><div class="value">' +
            value +
            "</div></div>",
        )
        .join("") +
      "</div></div>";
  content +=
    '<div class="toolbar account-events-heading"><h2>Account events <span class="muted">' +
    c.events.length +
    '</span></h2><button class="copy-button" data-copy="' +
    escape(activeAddress) +
    '">Copy address</button></div>' +
    eventTable(c, false);
  return content;
}
function render() {
  const focused = document.activeElement;
  const focusId = ["account-filter", "event-filter"].includes(focused?.id)
    ? focused.id
    : null;
  const caret = focusId ? focused.selectionStart : null;
  const c = currentContext();
  $("#overview").innerHTML = stats();
  $("#accounts-tab").classList.toggle(
    "active",
    activeView === "accounts" || activeView === "account",
  );
  $("#events-tab").classList.toggle("active", activeView === "events");
  $("#freshness").textContent = c.loading
    ? "Updating from Block Manager…"
    : c.fetchedAt
      ? "Read " + date(c.fetchedAt)
      : "Waiting for first read";
  $("#refresh").disabled = c.loading;
  const exportControl = $("#export-snapshot");
  const account = activeView === "account" ? accounts.get(activeAddress) : null;
  exportControl.hidden = !["account", "events"].includes(activeView);
  exportControl.disabled = c.loading || !!account?.loading || (!c.loaded && !account?.data);
  $("#error").hidden = !c.error;
  $("#error").textContent = c.error || "";
  if (activeView === "account") $("#content").innerHTML = detail();
  else if (activeView === "events") $("#content").innerHTML = eventTable(c);
  else $("#content").innerHTML = accountTable() + pagination(c);
  if (focusId && document.getElementById(focusId)) {
    const input = document.getElementById(focusId);
    input.focus();
    input.setSelectionRange(caret, caret);
  }
  $("#load-older")?.addEventListener("click", () =>
    loadEvents(activeView === "account" ? activeAddress : "", true),
  );
  $("#event-filter")?.addEventListener("input", (e) => {
    const pos = e.target.selectionStart;
    nameFilter = e.target.value;
    render();
    const input = $("#event-filter");
    input.focus();
    input.setSelectionRange(pos, pos);
  });
  $("#account-filter")?.addEventListener("input", (e) => {
    const pos = e.target.selectionStart;
    accountFilter = e.target.value;
    render();
    const input = $("#account-filter");
    input.focus();
    input.setSelectionRange(pos, pos);
  });
  document.querySelectorAll("[data-expand]").forEach((button) =>
    button.addEventListener("click", () => {
      const row = document.getElementById(button.dataset.expand);
      row.hidden = !row.hidden;
      button.setAttribute("aria-expanded", String(!row.hidden));
      button.querySelector(".subline").textContent = row.hidden
        ? "View fields"
        : "Hide fields";
    }),
  );
  document.querySelectorAll("[data-copy]").forEach((button) =>
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.copy);
        const text = button.textContent;
        button.textContent = "Copied";
        setTimeout(() => {
          if (button.isConnected) button.textContent = text;
        }, 1500);
      } catch {
        button.textContent = "Copy unavailable";
      }
    }),
  );
}
async function route() {
  const hash = location.hash.slice(1) || "/accounts";
  nameFilter = "";
  $("#snapshot-feedback").textContent = "";
  $("#search-error").textContent = "";
  if (hash.startsWith("/account/")) {
    try {
      activeAddress = normalize(decodeURIComponent(hash.slice(9)));
      activeView = "account";
      $("#search-error").textContent = "";
      render();
      loadAccount(activeAddress);
      if (!context(activeAddress).loaded) loadEvents(activeAddress);
    } catch (error) {
      $("#search-error").textContent = error.message;
      activeView = "accounts";
      render();
    }
  } else {
    activeAddress = "";
    activeView = hash === "/events" ? "events" : "accounts";
    render();
    if (!context("").loaded && !context("").loading) loadEvents("");
  }
}
$("#search").addEventListener("submit", (event) => {
  event.preventDefault();
  try {
    const address = normalize($("#address").value);
    $("#search-error").textContent = "";
    if (location.hash === accountURL(address)) {
      loadAccount(address, true);
      loadEvents(address);
    } else location.hash = accountURL(address);
  } catch (error) {
    $("#search-error").textContent = error.message;
  }
});
$("#refresh").addEventListener("click", () => {
  const address = activeView === "account" ? activeAddress : "";
  loadEvents(address);
  if (address) loadAccount(address, true);
  else loadAccounts(true);
});
$("#export-snapshot").addEventListener("click", () => {
  const feedback = $("#snapshot-feedback");
  try {
    const address = activeView === "account" ? activeAddress : null;
    const json = makeSnapshot({ address, account: accounts.get(address), context: currentContext() });
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = address === null ? "shellnet-events-snapshot.json" :
      "shellnet-account-" + address.slice(0, 8) + "-" + address.slice(65, 73) + ".json";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    feedback.textContent = "Exported a local snapshot of loaded data. This file is not a chain proof.";
  } catch (error) {
    feedback.textContent = error.message;
  }
});
$("#about").addEventListener("click", () => $("#coverage").showModal());
$("#close-coverage").addEventListener("click", () => $("#coverage").close());
window.addEventListener("hashchange", route);
const wasmReady = loadWasm();
wasmReady.catch((error) => {
  $("#error").hidden = false;
  $("#error").textContent = error.message;
});
route();
if (activeView === "account") loadEvents("");
loadAccounts();
