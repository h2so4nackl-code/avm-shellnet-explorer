export const version = "1.21.0";
export const maxEvents = 1000;
const maxBytes = 4 * 1024 * 1024;
const fullAddress = /^[0-9a-f]{64}:[0-9a-f]{64}$/;
const hex = /^[0-9a-f]{64}$/;

export function makeSnapshot({ address, account, context, now = new Date() }) {
  if (address !== null && !fullAddress.test(address))
    throw new Error("Cannot export an invalid full AVM address.");
  if (account?.loading || context.loading)
    throw new Error("Wait for the current reads to finish before exporting.");
  if (!account?.data && !context.loaded)
    throw new Error("No successful account or event read to export.");
  if (context.loaded && context.events.length > maxEvents)
    throw new Error("More than 1,000 loaded events. Refresh to export a smaller snapshot.");

  let state = null;
  if (address !== null) {
    const data = account?.data;
    if (data && (data.account_id !== address.slice(65) || !hex.test(data.data_hash) || data.data_hash_verified !== true))
      throw new Error("Account state does not match the requested account.");
    state = {
      status: data ? "observed" : account?.error ? "read_failed" : "not_read",
      read_at: data ? account.fetchedAt ?? null : null,
      state: data ?? null,
      blake3_data_hash_checked_at_read: !!data,
    };
  }
  const events = context.loaded ? context.events : [];
  if (address !== null && events.some((row) => row.src_dapp_id + ":" + row.src_account !== address))
    throw new Error("Cannot export events outside the requested DApp/account.");
  const snapshot = {
    schema: "avm-shellnet-explorer-snapshot/v1",
    tool_version: version,
    exported_at: now.toISOString(),
    network_label: "Shellnet",
    source: "Shellnet Block Manager",
    scope: address === null ? "loaded_network_events" : "requested_account",
    requested_address: address,
    proof_boundary: {
      canonical_chain_independently_verified: false,
      event_inclusion_proofs_verified: false,
      completeness_verified: false,
      same_block_account_and_events_verified: false,
    },
    account: state,
    event_view: {
      status: context.loaded ? "observed" : context.error ? "read_failed" : "not_read",
      last_page_read_at: context.loaded ? context.fetchedAt ?? null : null,
      latest_attempt_failed: !!context.error,
      pages_loaded: context.loaded ? context.pagesLoaded : 0,
      has_previous_as_reported: context.loaded ? context.hasPrevious : null,
      oldest_cursor_as_reported: context.loaded ? context.cursor : null,
      filter_applied: false,
      count: events.length,
      events,
    },
  };
  const json = JSON.stringify(snapshot, null, 2) + "\n";
  if (new TextEncoder().encode(json).length > maxBytes)
    throw new Error("The snapshot exceeds 4 MiB. Refresh or choose an individual account.");
  return json;
}
