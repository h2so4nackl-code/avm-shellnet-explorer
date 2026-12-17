import { openSync, fstatSync, readSync, closeSync, constants } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const maxBytes = 4 * 1024 * 1024;
const isHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const maxUint128 = (1n << 128n) - 1n;

function assert(ok, message) {
  if (!ok) throw new Error(message);
}

function load(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    assert(fstatSync(fd).isFile(), "Input must be a regular file.");
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let used = 0;
    while (used < buf.length) {
      const n = readSync(fd, buf, used, buf.length - used, null);
      if (!n) break;
      used += n;
    }
    assert(used <= maxBytes, "Snapshot exceeds 4 MiB.");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, used)));
  } finally {
    closeSync(fd);
  }
}

function inspect(snapshot) {
  assert(snapshot?.schema === "avm-shellnet-explorer-snapshot/v1" &&
    snapshot.network_label === "Shellnet" && snapshot.source === "Shellnet Block Manager",
  "Expected a Shellnet Explorer v1 snapshot.");
  const address = snapshot.requested_address;
  assert((address === null && snapshot.scope === "loaded_network_events" && snapshot.account === null) ||
    (typeof address === "string" && /^[a-f0-9]{64}:[a-f0-9]{64}$/.test(address) &&
      snapshot.scope === "requested_account"), "Invalid snapshot scope.");
  const exportedAt = Date.parse(snapshot.exported_at);
  assert(typeof snapshot.exported_at === "string" && Number.isFinite(exportedAt) &&
    new Date(exportedAt).toISOString() === snapshot.exported_at, "Invalid or noncanonical export time.");

  const view = snapshot.event_view;
  const statuses = ["observed", "read_failed", "not_read"];
  assert(statuses.includes(view?.status) && Array.isArray(view.events) &&
    view.events.length <= 1000 && view.count === view.events.length &&
    typeof view.latest_attempt_failed === "boolean" &&
    (view.status === "observed" || view.count === 0) && view.filter_applied === false,
  "Invalid event view or filtered rows.");
  const events = new Map();
  for (const event of view.events) {
    assert(typeof event?.chain_order === "string" && /^[a-f0-9]{1,256}$/i.test(event.chain_order) &&
      isHash(event.src_dapp_id) && isHash(event.src_account), "Invalid event identity.");
    const identity = event.src_dapp_id + ":" + event.src_account;
    assert(address === null || identity === address, "Event is outside the requested account.");
    const key = identity + "/" + event.chain_order;
    assert(!events.has(key), "Duplicate event identity.");
    events.set(key, event);
  }

  const account = snapshot.account;
  const balances = new Map();
  if (address !== null) {
    assert(statuses.includes(account?.status), "Invalid account observation.");
    if (account.status === "observed") {
      const data = account.state;
      assert(data?.account_id === address.slice(65) && isHash(data.data_hash) &&
        data.data_hash_verified === true && account.blake3_data_hash_checked_at_read === true &&
        data.balances !== null && typeof data.balances === "object" && !Array.isArray(data.balances),
      "Account record does not match the requested address.");
      for (const [id, raw] of Object.entries(data.balances)) {
        assert(/^(0|[1-9][0-9]{0,9})$/.test(id) && Number(id) <= 4294967295 &&
          typeof raw === "string" && /^(0|[1-9][0-9]{0,38})$/.test(raw) && BigInt(raw) <= maxUint128,
        "Invalid recorded currency ID or amount.");
        balances.set(id, raw);
      }
    } else {
      assert(account.state === null, "Unexpected account state for an unsuccessful read.");
    }
  }
  return { address, account, view, events, balances };
}

function compare(before, after) {
  const a = inspect(before), b = inspect(after);
  assert(a.address === b.address, "Snapshot scopes differ.");
  assert(Date.parse(before.exported_at) <= Date.parse(after.exported_at), "Export times are reversed.");
  const eventCompared = [a, b].every(({ view }) => view.status === "observed" && !view.latest_attempt_failed);
  const balancesCompared = a.account?.status === "observed" && b.account?.status === "observed";
  const balanceChanges = balancesCompared ? [...new Set([...a.balances.keys(), ...b.balances.keys()])]
    .sort((x, y) => Number(x) - Number(y)).flatMap((currency_id) => {
      const previous_raw = a.balances.get(currency_id) ?? null;
      const current_raw = b.balances.get(currency_id) ?? null;
      if (previous_raw === current_raw) return [];
      const delta_raw = previous_raw === null || current_raw === null
        ? null : String(BigInt(current_raw) - BigInt(previous_raw));
      return [{ currency_id, previous_raw, current_raw, delta_raw }];
    }) : null;

  return {
    schema: "avm-shellnet-explorer-comparison/v1",
    comparison_scope: "saved views only; no chain completeness, provenance, same-block alignment or finality proof",
    requested_address: a.address,
    previous_exported_at: before.exported_at,
    current_exported_at: after.exported_at,
    account_statuses: [a.account?.status ?? null, b.account?.status ?? null],
    event_statuses: [a.view.status, b.view.status],
    event_latest_attempt_failed: [a.view.latest_attempt_failed, b.view.latest_attempt_failed],
    account_balance_changes: balanceChanges,
    event_view_differences: eventCompared ? {
      newly_visible: [...b.events.keys()].filter((k) => !a.events.has(k)).sort(),
      not_visible_in_current_view: [...a.events.keys()].filter((k) => !b.events.has(k)).sort(),
      changed_record: [...b.events.keys()].filter((k) =>
        a.events.has(k) && !isDeepStrictEqual(a.events.get(k), b.events.get(k))).sort(),
    } : null,
  };
}

const [,, ...args] = process.argv;
try {
  assert(args.length === 2, "Usage: node scripts/compare-snapshots.mjs BEFORE.json AFTER.json");
  console.log(JSON.stringify(compare(load(args[0]), load(args[1])), null, 2));
} catch (error) {
  console.error(`Snapshot comparison failed: ${error.message}`);
  process.exitCode = 2;
}
