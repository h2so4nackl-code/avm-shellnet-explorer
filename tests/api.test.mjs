import test from "node:test";
import assert from "node:assert/strict";
import { api, eventQuery, SEEDS } from "../worker/api.js";
test("validates address and cursor before sending any request", async () => {
  assert.throws(() => eventQuery("bad", null));
  assert.throws(() => eventQuery(null, '"}'));
  let count = 0;
  const result = await api(
    new URL("https://explorer.test/api/account?address=bad"),
    async () => {
      count++;
    },
  );
  assert.equal(result.status, 400);
  assert.equal(count, 0);
});
test("propagates GraphQL errors instead of returning an empty network", async () => {
  const result = await api(
    new URL("https://explorer.test/api/events"),
    async () => Response.json({ errors: [{ message: "unavailable" }] }),
  );
  assert.equal(result.status, 502);
  assert.match(result.data.error, /unavailable/);
});
test("rejects events from another account in filtered responses", async () => {
  const result = await api(
    new URL("https://explorer.test/api/events?address=" + SEEDS[0].address),
    async () =>
      Response.json({
        data: {
          blockchain: {
            avm_events: {
              pageInfo: { hasPreviousPage: false },
              edges: [
                {
                  node: {
                    chain_order: "1",
                    time: 1,
                    event_name: "test",
                    kind: "EXTERNAL",
                    fields: [],
                    src_dapp_id: "a".repeat(64),
                    src_account: "a".repeat(64),
                  },
                },
              ],
            },
          },
        },
      }),
  );
  assert.equal(result.status, 502);
  assert.match(result.data.error, /different account/);
});
test("preserves account response and treats 404 separately", async () => {
  const url = new URL(
    "https://explorer.test/api/account?address=" + SEEDS[0].address,
  );
  const missing = await api(url, async () => new Response("", { status: 404 }));
  assert.equal(missing.status, 404);
  const valid = await api(url, async () => Response.json({ boc: "test" }));
  assert.equal(valid.data.boc, "test");
});
