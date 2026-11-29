export const READER = "https://shellnet.ackinacki.org";
export const ADDRESS = /^[0-9a-f]{64}:[0-9a-f]{64}$/;
export const SEEDS = [
  {
    address:
      "51f87c509122d9596d67f96e05f84bfdeb506ffa7cd70426a2d9109be3409896:51f87c509122d9596d67f96e05f84bfdeb506ffa7cd70426a2d9109be3409896",
    label: "SHELL test minter",
    source: "SDK 0.6.7",
  },
  {
    address:
      "0c645e8bb3606e494feaabc3c5b185afd572c0b60936030477fcc84cf5d2f812:0c645e8bb3606e494feaabc3c5b185afd572c0b60936030477fcc84cf5d2f812",
    label: "NACKL test minter",
    source: "SDK 0.6.7",
  },
  {
    address:
      "0198989ed35cfe90753aafcb8fddc552d14e4aafce672bb6f2c546c473fba407:0198989ed35cfe90753aafcb8fddc552d14e4aafce672bb6f2c546c473fba407",
    label: "Build attestations demo",
    source: "Published validation",
  },
  {
    address:
      "d36efd5f50ca2c331152d85757c15e7c6dd6babcbaa8692862eece30752e2e38:d36efd5f50ca2c331152d85757c15e7c6dd6babcbaa8692862eece30752e2e38",
    label: "AMS2 wallet · observed",
    source: "Observed wallet.setup event",
  },
];
export function eventQuery(address, before) {
  const filters = ["last: 50"];
  if (address) {
    if (!ADDRESS.test(address))
      throw new Error("Use dapp_id:account_id, with 64 hex digits each.");
    const [d, a] = address.split(":");
    filters.push(
      `src_dapp_id: ${JSON.stringify(d)}`,
      `src_account: ${JSON.stringify(a)}`,
    );
  }
  if (before) {
    if (!/^[a-zA-Z0-9_:-]{1,512}$/.test(before))
      throw new Error("Invalid event cursor.");
    filters.push(`before: ${JSON.stringify(before)}`);
  }
  return `{ blockchain { avm_events(${filters.join(", ")}) { pageInfo { hasPreviousPage startCursor } edges { node { chain_order block_id tx_hash time seq kind event_name event_class src_dapp_id src_account topics fields { name type value } } } } } }`;
}
export async function api(url, fetcher = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    if (url.pathname === "/api/events") {
      const query = eventQuery(
        url.searchParams.get("address"),
        url.searchParams.get("before"),
      );
      const res = await fetcher(READER + "/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
        signal: controller.signal,
      });
      if (!res.ok)
        throw new Error(`Block Manager returned HTTP ${res.status}.`);
      const json = await res.json();
      if (json.errors?.length)
        throw new Error(json.errors.map((x) => x.message).join(" "));
      const data = json.data?.blockchain?.avm_events;
      if (
        !Array.isArray(data?.edges) ||
        data.edges.length > 50 ||
        typeof data.pageInfo?.hasPreviousPage !== "boolean" ||
        (data.pageInfo.hasPreviousPage &&
          typeof data.pageInfo.startCursor !== "string")
      )
        throw new Error("Unexpected Block Manager event response.");
      for (const edge of data.edges) {
        const n = edge.node;
        const address = n?.src_dapp_id + ":" + n?.src_account;
        if (
          !ADDRESS.test(address) ||
          !Number.isSafeInteger(n.time) ||
          !Array.isArray(n.fields) ||
          typeof n.chain_order !== "string" ||
          typeof n.event_name !== "string" ||
          !["EXTERNAL", "INTERNAL"].includes(n.kind) ||
          !Number.isInteger(n.time) ||
          n.time < 0 ||
          n.time > 0xffffffff ||
          n.fields.some(
            (f) =>
              typeof f.name !== "string" ||
              typeof f.type !== "string" ||
              typeof f.value !== "string",
          )
        )
          throw new Error("Malformed AVM event.");
        if (
          url.searchParams.get("address") &&
          address !== url.searchParams.get("address")
        )
          throw new Error(
            "Block Manager returned events for a different account.",
          );
      }
      return {
        status: 200,
        data: {
          ...data,
          fetched_at: new Date().toISOString(),
          source: READER + "/graphql",
        },
      };
    }
    if (url.pathname === "/api/account") {
      const address = url.searchParams.get("address");
      if (!ADDRESS.test(address || ""))
        return {
          status: 400,
          data: { error: "Use dapp_id:account_id, with 64 hex digits each." },
        };
      const [d, a] = address.split(":");
      const res = await fetcher(
        `${READER}/v2/account?account_id=${a}&dapp_id=${d}`,
        { signal: controller.signal },
      );
      if (res.status === 404)
        return {
          status: 404,
          data: {
            error: "No account returned by the Block Manager for this address.",
          },
        };
      if (!res.ok)
        throw new Error(`Block Manager returned HTTP ${res.status}.`);
      const data = await res.json();
      if (typeof data.boc !== "string")
        throw new Error("Unexpected Block Manager account response.");
      return {
        status: 200,
        data: { boc: data.boc, fetched_at: new Date().toISOString() },
      };
    }
    return { status: 404, data: { error: "Unknown API route." } };
  } catch (error) {
    return {
      status:
        error.message?.startsWith("Use ") || error.message?.includes("cursor")
          ? 400
          : 502,
      data: {
        error:
          error.name === "AbortError"
            ? "Block Manager request timed out. Try refreshing."
            : error.message,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}
