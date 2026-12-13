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
