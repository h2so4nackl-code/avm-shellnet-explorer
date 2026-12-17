import test from "node:test";
import assert from "node:assert/strict";
import { makeSnapshot, maxEvents, version } from "../web/snapshot.js";

const d = "a".repeat(64), a = "b".repeat(64), address = d + ":" + a;
const when = "2026-12-13T21:15:00.000Z";
const event = { src_dapp_id: d, src_account: a, chain_order: "1", fields: [] };
const context = { loaded: true, pagesLoaded: 2, fetchedAt: when, hasPrevious: true, cursor: "1", events: [event] };
const account = { fetchedAt: "2026-12-13T21:16:00.000Z", data: {
  account_id: a, data_hash: "d".repeat(64), data_hash_verified: true, balances: { 2: "340282366920938463463374607431768211455" },
} };
const take = (updates = {}) => JSON.parse(makeSnapshot({ address, account, context,
  now: new Date(when), ...updates }));

test("account export preserves exact amounts, scopes and separate read times", () => {
  const out = take();
  assert.equal(out.tool_version, version);
  assert.equal(out.requested_address, address);
  assert.equal(out.account.read_at, account.fetchedAt);
  assert.deepEqual(out.account.state.balances, account.data.balances);
  assert.equal(out.account.blake3_data_hash_checked_at_read, true);
  assert.equal(out.event_view.last_page_read_at, when);
  assert.equal(out.event_view.filter_applied, false);
  assert.equal(out.event_view.pages_loaded, 2);
  assert.deepEqual(out.event_view.events, [event]);
  assert.ok(Object.values(out.proof_boundary).every((flag) => flag === false));
});
test("network view is event-only and marks retained pages after a failed attempt", () => {
  const out = take({ address: null, context: { ...context, error: "private error text" } });
  assert.equal(out.account, null);
  assert.equal(out.event_view.status, "observed");
  assert.equal(out.event_view.latest_attempt_failed, true);
  assert.equal(out.event_view.has_previous_as_reported, true);
  assert.ok(!JSON.stringify(out).includes("private error text"));
});
test("a successful empty read differs from failed and not-read views", () => {
  const goodEmpty = take({ account: null, context: { ...context, events: [] } });
  assert.equal(goodEmpty.event_view.count, 0);
  assert.equal(goodEmpty.event_view.status, "observed");
  const failed = take({ context: { loaded: false, error: "offline" } });
  assert.equal(failed.event_view.status, "read_failed");
  assert.equal(failed.event_view.last_page_read_at, null);
  assert.throws(() => take({ account: null, context: { loaded: false } }), /No successful/);
});
test("cross-DApp events, missing hash, loading and size caps fail closed", () => {
  assert.throws(() => take({ context: { ...context, events: [{...event, src_dapp_id: a}] } }), /outside/);
  assert.throws(() => take({ account: { data: { account_id: a } } }), /does not match/);
  assert.throws(() => take({ account: { ...account, loading: true } }), /Wait/);
  assert.throws(() => take({ context: { ...context, events: Array(maxEvents+1).fill(event) } }), /1,000/);
  assert.throws(() => take({ context: { ...context, events: [{...event, fields: ["y".repeat(4*1024*1024)]}] } }), /4 MiB/);
});

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function runCompare(before, after) {
  const dir = mkdtempSync(join(tmpdir(), "explorer-compare-"));
  try {
    const a = join(dir, "a.json"), b = join(dir, "b.json");
    writeFileSync(a, JSON.stringify(before));
    writeFileSync(b, JSON.stringify(after));
    const cli = fileURLToPath(new URL("../scripts/compare-snapshots.mjs", import.meta.url));
    return spawnSync(process.execPath, [cli, a, b], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("offline comparison keeps exact currency deltas and scoped event differences", () => {
  const before = take(), after = take();
  after.account.state.balances[2] = "1";
  after.account.state.balances[3] = "0";
  after.event_view.events = [{ ...event, chain_order: "2" }];
  const a = runCompare(before, after), b = runCompare(before, after);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(a.stdout, b.stdout);
  const report = JSON.parse(a.stdout);
  assert.equal(report.account_balance_changes[0].delta_raw, "-340282366920938463463374607431768211454");
  assert.equal(report.account_balance_changes[1].delta_raw, null);
  assert.deepEqual(report.event_view_differences.not_visible_in_current_view, [address + "/1"]);
  assert.deepEqual(report.event_view_differences.newly_visible, [address + "/2"]);
});

test("incomplete or failed reads never masquerade as disappearance", () => {
  const before = take(), after = take({ context: { ...context, error: "retry failed" } });
  after.account = {status: "read_failed", state: null};
  const out = runCompare(before, after);
  assert.equal(out.status, 0, out.stderr);
  const report = JSON.parse(out.stdout);
  assert.equal(report.event_view_differences, null);
  assert.equal(report.account_balance_changes, null);
});

test("comparator rejects mismatched scope, duplicate rows and reversed timestamps", () => {
  assert.equal(runCompare(take(), take({address: null})).status, 2);
  assert.equal(runCompare(take(), take({context: {...context, events: [event, event]}})).status, 2);
  assert.equal(runCompare(take(), take({now: new Date("2020-01-01T00:00:00Z")})).status, 2);
});


test("offline comparison rejects ambiguous and normalized-away timestamps", () => {
  for (const exported_at of ["2026-02-30T00:00:00.000Z", "12/13/2026", "2026-12-13T21:15:00Z"]) {
    const report = runCompare(take(), { ...take(), exported_at });
    assert.equal(report.status, 2);
    assert.match(report.stderr, /noncanonical export time/);
  }
});
