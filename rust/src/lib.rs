//! Strict account readback decoder for AVM SDK 0.6.7.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

struct Reader<'a> {
    bytes: &'a [u8],
    offset: usize,
}
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.offset.checked_add(n).ok_or("length overflow")?;
        let value = self
            .bytes
            .get(self.offset..end)
            .ok_or("truncated account payload")?;
        self.offset = end;
        Ok(value)
    }
    fn number(&mut self, n: usize) -> Result<u128, String> {
        let mut bytes = [0u8; 16];
        bytes[..n].copy_from_slice(self.take(n)?);
        Ok(u128::from_le_bytes(bytes))
    }
    fn optional(&mut self, n: usize) -> Result<Option<&'a [u8]>, String> {
        match self.number(1)? {
            0 => Ok(None),
            1 => Ok(Some(self.take(n)?)),
            _ => Err("invalid option tag".into()),
        }
    }
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn decode_account(input: &Value) -> Result<Value, String> {
    let boc = input
        .get("boc")
        .and_then(Value::as_str)
        .ok_or("account response has no boc")?;
    if boc.len() > 8_500_000 {
        return Err("account payload exceeds supported size".into());
    }
    let bytes = STANDARD
        .decode(boc)
        .map_err(|_| "invalid base64 account payload")?;
    if bytes.starts_with(&[0xb5, 0xee, 0x9c, 0x72]) {
        return Err("address returned a TVM account, not an AVM account".into());
    }
    let mut r = Reader {
        bytes: &bytes,
        offset: 0,
    };
    if r.number(4)? != 2 {
        return Err("unsupported AVM account version".into());
    }
    let account_hash = hex(r.take(32)?);
    let account_id = hex(r.take(32)?);
    let storage_bytes = r.number(4)? as u64;
    let storage_last_paid = r.number(4)? as u64;
    let storage_due_payment = r
        .optional(16)?
        .map(|s| u128::from_le_bytes(s.try_into().unwrap()).to_string());
    let last_transaction_lt = r.number(8)?.to_string();
    let count = r.number(8)? as u64;
    if count > 4096 {
        return Err("too many currency balances".into());
    }
    let mut balances = serde_json::Map::new();
    for _ in 0..count {
        let currency = r.number(4)?.to_string();
        let amount = r.number(16)?.to_string();
        if balances.insert(currency, json!(amount)).is_some() {
            return Err("duplicate currency balance".into());
        }
    }
    let init_code_hash = r.optional(32)?.map(hex);
    let state_number = r.number(4)?;
    let state = match state_number {
        0 => "no_code",
        1 => "active",
        2 => {
            r.take(32)?;
            "frozen"
        }
        _ => return Err("unsupported account state".into()),
    };
    let code_hash = r.optional(32)?.map(hex);
    let data_hash = r.optional(32)?.map(hex);
    let data = match r.number(1)? {
        0 => None,
        1 => {
            let len = r.number(8)?;
            if len > 4 * 1024 * 1024 + 65536 {
                return Err("account data exceeds supported size".into());
            }
            Some(r.take(len as usize)?)
        }
        _ => return Err("invalid data option".into()),
    };
    if r.offset != bytes.len() {
        return Err("unexpected trailing account bytes".into());
    }
    if data.is_none() || data_hash.is_none() {
        return Err("account has no data or data hash".into());
    }
    if (state_number == 0 && (code_hash.is_some() || init_code_hash.is_some()))
        || (state_number != 0 && (code_hash.is_none() || code_hash != init_code_hash))
    {
        return Err("inconsistent account code hashes".into());
    }
    let data = data.unwrap();
    let verified = blake3::hash(data).to_hex().to_string();
    if Some(&verified) != data_hash.as_ref() {
        return Err("account data BLAKE3 hash mismatch".into());
    }
    Ok(
        json!({"state":state,"account_id":account_id,"account_hash":account_hash,
        "balances":balances,"code_hash":code_hash,"data_hash":data_hash,"data_hash_verified":true,
        "data_bytes":data.len(),"data_preview":hex(&data[..data.len().min(128)]),
        "storage_bytes":storage_bytes,"storage_last_paid":storage_last_paid,
        "storage_due_payment":storage_due_payment,"last_transaction_lt":last_transaction_lt}),
    )
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn allocate(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}

// The JS host passes only buffers allocated by allocate, and releases them once.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn release(ptr: *mut u8, len: usize) {
    unsafe {
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
    }
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn decode(ptr: *const u8, len: usize) -> u64 {
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    let result = serde_json::from_slice(bytes)
        .map_err(|e| e.to_string())
        .and_then(|v| decode_account(&v));
    let json = match result {
        Ok(v) => json!({"ok":v}),
        Err(e) => json!({"error":e}),
    };
    let output = serde_json::to_vec(&json).unwrap().into_boxed_slice();
    let length = output.len();
    let pointer = Box::into_raw(output) as *mut u8;
    ((pointer as u64) << 32) | length as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_bad_payloads() {
        assert!(decode_account(&json!({"boc":"AAAA"})).is_err());
        assert!(decode_account(&json!({"boc":"not base64"})).is_err());
        assert!(decode_account(&json!({})).is_err());
    }
}

#[cfg(test)]
mod roundtrip_tests {
    use super::*;
    fn payload() -> Vec<u8> {
        let mut b = 2u32.to_le_bytes().to_vec();
        b.extend([0x11; 32]);
        b.extend([0x22; 32]);
        b.extend(100u32.to_le_bytes());
        b.extend(1u32.to_le_bytes());
        b.push(0);
        b.extend(u64::MAX.to_le_bytes());
        b.extend(1u64.to_le_bytes());
        b.extend(2u32.to_le_bytes());
        b.extend(u128::MAX.to_le_bytes());
        b.push(1);
        b.extend([0x33; 32]);
        b.extend(1u32.to_le_bytes());
        b.push(1);
        b.extend([0x33; 32]);
        b.push(1);
        b.extend(blake3::hash(b"state").as_bytes());
        b.push(1);
        b.extend(5u64.to_le_bytes());
        b.extend(b"state");
        b
    }
    #[test]
    fn preserves_full_width_balances_and_checks_data_hash() {
        let bytes = payload();
        let account = decode_account(&json!({"boc":STANDARD.encode(&bytes)})).unwrap();
        assert_eq!(account["balances"]["2"], u128::MAX.to_string());
        assert_eq!(account["last_transaction_lt"], u64::MAX.to_string());
        assert_eq!(account["data_hash_verified"], true);
        let mut damaged = bytes;
        *damaged.last_mut().unwrap() ^= 1;
        assert!(
            decode_account(&json!({"boc":STANDARD.encode(damaged)}))
                .unwrap_err()
                .contains("hash mismatch")
        );
    }
    #[test]
    fn rejects_truncation_trailing_bytes_and_inconsistent_code() {
        let bytes = payload();
        for length in [0, 4, 64, 130, bytes.len() - 1] {
            assert!(decode_account(&json!({"boc":STANDARD.encode(&bytes[..length])})).is_err());
        }
        let mut trailing = bytes.clone();
        trailing.push(0);
        assert!(decode_account(&json!({"boc":STANDARD.encode(trailing)})).is_err());
        let mut wrong_code = bytes;
        wrong_code[154] ^= 1;
        assert!(decode_account(&json!({"boc":STANDARD.encode(wrong_code)})).is_err());
    }
}
