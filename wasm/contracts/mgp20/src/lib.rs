//! # mgp20-jar
//!
//! A tip jar: an MGP-20 (MLCNS) contract wallet that other accounts pre-authorise,
//! so a tip is settled by whoever is owed it instead of by a backend that has to
//! hold money in the meantime.
//!
//! ## Money flow
//!
//! A jar holds MLCNS like any other account. There is no "deposit" call, because
//! there is nothing to call: sending MLCNS to the contract's address credits it, and
//! `balance` reads the jar back. What a contract *can* do is move value it owns
//! (`mgp20_transfer`) and value someone approved it to spend (`mgp20_transfer_from`)
//! — and the host forces the second one to be this contract, so an account that
//! never approved a jar cannot be drained by naming it.
//!
//! | message | who may send it | what it does |
//! |---------|-----------------|--------------|
//! | `{"tip":{"to":"mall1…","amount":250}}` | anyone | pulls `amount` from the *caller's* allowance to this jar and pays `to` |
//! | `{"claim":{"from":"mall1…","to":"mall1…","amount":250}}` | `to`, or the owner | settles a tip someone else pre-authorised |
//! | `{"pay":{"to":"mall1…","amount":250}}` | the owner | pays out of the jar's own balance |
//! | `{"split":{"to":["mall1a","mall1b"],"amount":250}}` | the owner | equal shares, remainder to the first |
//! | `{"approve":{"spender":"mall1…","amount":500}}` | the owner | lets another account pull from the jar |
//! | `{"store":{"key":"fee","value":"2"}}` | the owner | free-form config under `cfg:<key>` |
//! | `{"forget":{"key":"fee"}}` | the owner | clears one config entry |
//! | `{"set_owner":{"owner":"mall1…"}}` | the owner | hands the jar over |
//!
//! Queries — `whoami`, `balance_of`, `allowance_from`, `get`, `summary` — are
//! read-only: the host refuses every mutating import during a query, so a front-end
//! can render a jar's state with no transaction and no risk.
//!
//! ## Two kinds of "no"
//!
//! `Err(Failure)` means the *message* was wrong (a field is missing, an address is
//! malformed) and nothing happened. `{"ok":false,…}` means the chain refused the
//! *action* (not the owner, allowance too small). Handlers use the first for input
//! validation so a typo is reported as a typo, and the second for outcomes a caller
//! has to branch on.
//!
//! There is no revert. A `split` whose third leg fails has already paid the first
//! two, so multi-leg operations report per-leg results rather than one success flag,
//! and the counters only cover the legs that moved. Every handler therefore runs in
//! the same order: validate the message, authorise the caller, move value, then
//! write state.

// A contract is `no_std` only where it runs on chain. Off-chain the same source is
// compiled into a host test binary, which wants std's allocator, panic machinery and
// test harness — and a cdylib target has to supply all three itself.
#![cfg_attr(target_arch = "wasm32", no_std)]

extern crate alloc;

use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

use mallchain_sdk::json::{Json, Reply};
use mallchain_sdk::{contract, host, Failure, Outcome};

/// A panic traps the execution: the keeper's branched store discards the writes and
/// the message fails. Every reachable failure in this contract is meant to return a
/// reply instead, so arriving here means a bug — and an honest trap is better than a
/// reply built on half-validated state.
#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn trap(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

contract! {
    instantiate: instantiate,
    execute: execute,
    query: query,
}

// State keys. The host namespaces them under the contract's own address, so these
// are short and local — two jars never collide.
const NAME: &str = "name";
const OWNER: &str = "owner";
const PAID: &str = "paid";
const TOTAL_OUT: &str = "total_out";
const CONFIG: &str = "cfg:";

/// Recipients per `split`, bounded because each leg is a metered host call inside
/// one 64 KiB heap (`mallchain_sdk::HEAP_BYTES`).
const MAX_SPLIT: usize = 20;

/// Length caps, so config writes cannot fill contract state with a megabyte.
const MAX_NAME: usize = 120;
const MAX_KEY: usize = 64;
const MAX_VALUE: usize = 512;

// ---------------------------------------------------------------------------
// Shared pieces, before the handlers that use them
// ---------------------------------------------------------------------------

/// Whoever may move this jar's own funds.
///
/// Falls back to `admin`, which `InstantiateContract` writes as the creator before
/// `_instantiate` runs, so a jar whose owner record was lost still has an owner
/// rather than being open to whoever asks first.
fn owner() -> String {
    let stored = read(OWNER);
    if stored.is_empty() {
        read("admin")
    } else {
        stored
    }
}

/// The caller's address, or a refusal reply. Authorization is checked before any
/// host call, so a stranger cannot spend a leg of the jar's balance.
fn only_owner() -> Result<String, Vec<u8>> {
    let owner = owner();
    if owner.is_empty() {
        return Err(Reply::fail("this jar has no owner record").finish());
    }
    if host::sender() != owner {
        return Err(Reply::fail("only the jar owner may do this").finish());
    }
    Ok(owner)
}

macro_rules! owner_only {
    () => {
        match only_owner() {
            Ok(address) => address,
            Err(reply) => return Ok(reply),
        }
    };
}

fn read(key: &str) -> String {
    host::get(key)
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_default()
}

/// Add to a u64 counter, reading 0 for a jar that never initialised one.
fn bump(key: &str, by: u64) -> u64 {
    let next = host::get_u64(key).saturating_add(by);
    host::set_u64(key, next);
    next
}

/// The reply every money-moving operation gives back, counters already advanced.
fn paid_reply(operation: &str, from: &str, to: &str, amount: u64) -> Reply {
    let paid = bump(PAID, 1);
    let total = bump(TOTAL_OUT, amount);
    Reply::ok()
        .str("operation", operation)
        .str("from", from)
        .str("to", to)
        .u64("amount", amount)
        .u64("paid", paid)
        .u64("total_out", total)
}

/// A wallet address, structurally.
///
/// Deliberately not a bech32 decoder: the token keeper is the authority on whether
/// an address exists and answers status 1 when it does not. This rejects the
/// mistakes a user can see for themselves — an email, an empty string, a token id —
/// before any call is made or metered. No HRP is assumed, so the older fixtures
/// still work.
fn is_address(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() < 8 || bytes.len() > 64 {
        return false;
    }
    // The bech32 separator, then lowercase alphanumeric either side of it.
    let mut seen_separator = false;
    for byte in bytes {
        match byte {
            b'1' => seen_separator = true,
            b'a'..=b'z' | b'0'..=b'9' => {}
            _ => return false,
        }
    }
    seen_separator
}

fn address_field<'a>(body: &'a Json<'_>, key: &str) -> Result<&'a str, Failure> {
    let text = body.str_field(key)?;
    if !is_address(text) {
        return Err(Failure::new(&format!("\"{}\" is not a wallet address", key)));
    }
    Ok(text)
}

/// An amount worth a host call. Zero is refused here rather than at the keeper, so
/// a caller never sees a successful transfer of nothing.
fn amount_field(body: &Json) -> Result<u64, Failure> {
    let amount = body.u64_field("amount")?;
    if amount == 0 {
        return Err(Failure::new("\"amount\" must be greater than zero"));
    }
    Ok(amount)
}

fn config_key(body: &Json) -> Result<String, Failure> {
    let key = body.str_field("key")?;
    if key.len() > MAX_KEY {
        return Err(Failure::new(&format!(
            "\"key\" is longer than {} bytes",
            MAX_KEY
        )));
    }
    Ok(format!("{}{}", CONFIG, key))
}

/// What `split` is about to do, computed before any of it can fail partway.
///
/// `parts` is trusted to be in range by the caller. Each recipient gets `each`, and
/// the first takes the remainder so the legs add up to `total` exactly — a tip
/// divided three ways must not lose a micron to rounding.
fn plan<'a>(total: u64, recipients: &[&'a str]) -> Result<Vec<(&'a str, u64)>, Failure> {
    if recipients.is_empty() {
        return Err(Failure::new("\"to\" must hold at least one address"));
    }
    if recipients.len() > MAX_SPLIT {
        return Err(Failure::new(&format!(
            "\"to\" holds more than {} addresses",
            MAX_SPLIT
        )));
    }
    let parts = recipients.len() as u64;
    let each = total / parts;
    let remainder = total % parts;
    let mut legs = Vec::with_capacity(recipients.len());
    for (index, to) in recipients.iter().enumerate() {
        if !is_address(to) {
            return Err(Failure::new(&format!(
                "\"to\"[{}] is not a wallet address",
                index
            )));
        }
        let share = each + if index == 0 { remainder } else { 0 };
        legs.push((*to, share));
    }
    Ok(legs)
}

// ---------------------------------------------------------------------------
// Instantiate
// ---------------------------------------------------------------------------

fn instantiate(msg: &Json) -> Outcome {
    let name = msg.str_field("name")?;
    if name.len() > MAX_NAME {
        return Err(Failure::new(&format!(
            "\"name\" is longer than {} bytes",
            MAX_NAME
        )));
    }
    let sender = host::sender();
    // `owner` is optional: a jar is its creator's until it is handed over.
    let owner = match msg.get("owner") {
        Some(value) => match value.as_str() {
            Some(text) if is_address(text) => text,
            _ => return Err(Failure::new("\"owner\" must be a wallet address")),
        },
        None => sender.as_str(),
    };
    if owner.is_empty() {
        return Err(Failure::new(
            "no owner: the message names none and the host gave no sender",
        ));
    }

    // Every record has to land, or the jar would exist with nobody able to move its
    // funds. A refused write here means the host is in read-only mode, which cannot
    // happen during instantiation.
    if !host::set(NAME, name.as_bytes()) {
        return Ok(Reply::fail("could not store the jar name").finish());
    }
    if !host::set(OWNER, owner.as_bytes()) {
        return Ok(Reply::fail("could not store the jar owner").finish());
    }
    if !host::set_u64(PAID, 0) || !host::set_u64(TOTAL_OUT, 0) {
        return Ok(Reply::fail("could not open the jar counters").finish());
    }

    // `InstantiateContract` discards this reply — the keeper's own event carries the
    // address — but `_instantiate` must still return a region, and building one
    // proves the heap is wired up. Execute and query replies do reach the caller.
    Ok(Reply::ok()
        .str("name", name)
        .str("owner", owner)
        .str("contract", &host::contract_address())
        .finish())
}

// ---------------------------------------------------------------------------
// Execute
// ---------------------------------------------------------------------------

fn execute(msg: &Json) -> Outcome {
    let (op, body) = match msg.operation() {
        Some(pair) => pair,
        None => return Ok(Reply::fail("no operation in message").finish()),
    };
    match op {
        "tip" => tip(body),
        "claim" => claim(body),
        "pay" => pay(body),
        "split" => split(body),
        "approve" => approve(body),
        "store" => store(body),
        "forget" => forget(body),
        "set_owner" => set_owner(body),
        other => Ok(Reply::fail(&format!("unknown operation: {}", other)).finish()),
    }
}

/// Tip out of the caller's own allowance — the everyday path: approve the jar once,
/// then tip from any surface that can call a contract.
fn tip(body: &Json) -> Outcome {
    let to = address_field(body, "to")?;
    let amount = amount_field(body)?;
    let from = host::sender();
    if from.is_empty() {
        return Ok(Reply::fail("a tip needs a signing account").finish());
    }
    // Only ever the caller's own money: `pull` names this contract as the spender,
    // and the account drawn from is the caller.
    if !host::pull(&from, to, amount) {
        return Ok(
            Reply::fail("pull refused: approve this jar for at least the tip amount").finish(),
        );
    }
    Ok(paid_reply("tip", &from, to, amount).finish())
}

/// Settle a pre-authorised tip on someone else's behalf.
///
/// Restricted to the recipient or the jar owner, so a stranger cannot decide where
/// an allowance goes. The funds still only move as far as `from` approved, which is
/// the real limit.
fn claim(body: &Json) -> Outcome {
    let from = address_field(body, "from")?;
    let to = address_field(body, "to")?;
    let amount = amount_field(body)?;
    let sender = host::sender();
    // An empty sender must never match anything, least of all an empty owner
    // record: two blanks are equal, and that equality would read as permission.
    if sender.is_empty() {
        return Ok(Reply::fail("a claim needs a signing account").finish());
    }
    let owner = owner();
    if sender != to && (owner.is_empty() || sender != owner) {
        return Ok(
            Reply::fail("only the recipient or the jar owner may settle a claim").finish(),
        );
    }
    if !host::pull(from, to, amount) {
        return Ok(Reply::fail(
            "pull refused: that account's allowance to this jar is gone or too small",
        )
        .finish());
    }
    Ok(paid_reply("claim", from, to, amount).finish())
}

/// Pay out of the jar's own balance.
fn pay(body: &Json) -> Outcome {
    let to = address_field(body, "to")?;
    let amount = amount_field(body)?;
    let from = owner_only!();
    if !host::send(to, amount) {
        return Ok(Reply::fail("transfer refused: the jar balance is short").finish());
    }
    Ok(paid_reply("pay", &from, to, amount).finish())
}

/// Equal shares from the jar's balance.
///
/// Legs run in order and none is undone, so the reply lists what each one did.
/// A zero share is reported as not sent rather than charged to the keeper for a
/// transfer of nothing.
fn split(body: &Json) -> Outcome {
    let recipients = body.str_list("to")?;
    let amount = amount_field(body)?;
    let legs = plan(amount, &recipients)?;
    let from = owner_only!();

    let mut results: Vec<(&str, u64, bool)> = Vec::with_capacity(legs.len());
    let mut moved: u64 = 0;
    let mut sent: u64 = 0;
    for (to, share) in legs {
        let done = share > 0 && host::send(to, share);
        if done {
            moved += share;
            sent += 1;
        }
        results.push((to, share, done));
    }

    let paid = bump(PAID, sent);
    let total = bump(TOTAL_OUT, moved);
    Ok(Reply::ok()
        .str("operation", "split")
        .str("from", &from)
        .u64("amount", amount)
        .u64("moved", moved)
        .u64("legs_sent", sent)
        .u64("paid", paid)
        .u64("total_out", total)
        .array_of("legs", results.len(), |index, reply| {
            let (to, share, done) = results[index];
            reply.str("to", to).u64("amount", share).bool("sent", done)
        })
        .finish())
}

/// Let another account pull from the jar.
fn approve(body: &Json) -> Outcome {
    let spender = address_field(body, "spender")?;
    let amount = body.u64_field("amount")?;
    owner_only!();
    if !host::allow(spender, amount) {
        return Ok(Reply::fail("approve refused by the token keeper").finish());
    }
    Ok(Reply::ok().str("spender", spender).u64("amount", amount).finish())
}

/// Config the jar's owner can set without deploying a new contract: a fee share, a
/// linked handle, whatever a front-end needs to read back.
fn store(body: &Json) -> Outcome {
    let key = config_key(body)?;
    let value = body.str_field("value")?;
    if value.len() > MAX_VALUE {
        return Err(Failure::new(&format!(
            "\"value\" is longer than {} bytes",
            MAX_VALUE
        )));
    }
    owner_only!();
    if !host::set(&key, value.as_bytes()) {
        return Ok(Reply::fail("storage_set refused — is this a query?").finish());
    }
    Ok(Reply::ok().str("key", &key).str("value", value).finish())
}

fn forget(body: &Json) -> Outcome {
    let key = config_key(body)?;
    owner_only!();
    // An empty value is the absence this contract reports for, so `get` and the
    // `read` helpers treat a cleared key as unset.
    if !host::set(&key, b"") {
        return Ok(Reply::fail("could not clear that key").finish());
    }
    Ok(Reply::ok().str("cleared", &key).finish())
}

fn set_owner(body: &Json) -> Outcome {
    let next = address_field(body, "owner")?;
    let previous = owner_only!();
    if !host::set(OWNER, next.as_bytes()) {
        return Ok(Reply::fail("could not store the new owner").finish());
    }
    Ok(Reply::ok().str("previous", &previous).str("owner", next).finish())
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

fn query(msg: &Json) -> Outcome {
    let (op, body) = match msg.operation() {
        Some(pair) => pair,
        None => return Ok(Reply::fail("no query in message").finish()),
    };
    match op {
        // The jar's own identity. A query has no signer, so `sender` reads empty,
        // and that is the honest answer rather than a guess.
        "whoami" => Ok(Reply::ok()
            .str("contract", &host::contract_address())
            .str("sender", &host::sender())
            .str("name", &read(NAME))
            .str("owner", &read(OWNER))
            .finish()),
        "balance_of" => {
            let address = address_field(body, "address")?;
            Ok(Reply::ok()
                .str("address", address)
                .u64("balance", host::balance(address))
                .finish())
        }
        "allowance_from" => {
            let wallet = address_field(body, "owner")?;
            Ok(Reply::ok()
                .str("owner", wallet)
                .u64("allowance", host::allowance(wallet))
                .finish())
        }
        "get" => {
            let key = config_key(body)?;
            Ok(match host::get(&key) {
                Some(bytes) => Reply::ok()
                    .str("key", &key)
                    .str("value", &String::from_utf8_lossy(&bytes))
                    .finish(),
                // A missing key is an empty result, not a failed query.
                None => Reply::ok().str("key", &key).null("value").finish(),
            })
        }
        "summary" => {
            let contract = host::contract_address();
            Ok(Reply::ok()
                .str("contract", &contract)
                .str("name", &read(NAME))
                .str("owner", &read(OWNER))
                .u64("balance", host::balance(&contract))
                .u64("paid", host::get_u64(PAID))
                .u64("total_out", host::get_u64(TOTAL_OUT))
                .finish())
        }
        other => Ok(Reply::fail(&format!("unknown query: {}", other)).finish()),
    }
}

// ---------------------------------------------------------------------------
// Tests (host)
//
// These cover the parts that are pure Rust: message validation, the split
// arithmetic, and the order of checks. Whether a leg really moved MLCNS is proven
// against the real host in x/wasm/keeper, where the module runs on a chain store.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    const ALICE: &str = "mall1kygh2sp4yp0chd42sg3rpm5qwer02cu0ulgxaw";
    const BOB: &str = "mall13gfn23xkd9jslxdzssz8z8sdeatcg0gzrks8sh";
    const CAROL: &str = "mall1cccccccccccccccccccccccccccccccccccccccccccccccccccc";

    /// A message that owns its text.
    ///
    /// `Json` borrows the document it was parsed from, so a built message needs
    /// something longer-lived than the expression that made it.
    struct Doc(String);

    impl Doc {
        fn new(text: impl Into<String>) -> Self {
            Doc(text.into())
        }

        fn json(&self) -> Json<'_> {
            mallchain_sdk::json::parse(self.0.as_bytes())
                .unwrap_or_else(|error| panic!("test message is not JSON: {} — {}", error, self.0))
        }

        fn reply(result: Outcome) -> String {
            String::from_utf8(result.expect("a message problem where a reply was expected"))
                .unwrap()
        }
    }

    #[test]
    fn addresses_are_checked_structurally_not_decoded() {
        assert!(is_address(ALICE));
        // The older HRP appears in the Go fixtures, so this must not be
        // prefix-specific.
        assert!(is_address("cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6ltukxm685"));
        assert!(!is_address("alice@example.com"));
        assert!(!is_address("mall1"));
        assert!(!is_address(""));
        assert!(!is_address("mall1 UPPERCASE"));
        assert!(!is_address(&format!("mall1{}", "a".repeat(64))));
    }

    #[test]
    fn a_malformed_message_fails_as_a_message_problem() {
        let doc = Doc::new(r#"{"tip":{"to":"not an address","amount":5}}"#);
        assert_eq!(
            execute(&doc.json()).unwrap_err().0,
            "\"to\" is not a wallet address"
        );

        let doc = Doc::new(format!(r#"{{"pay":{{"to":"{}"}}}}"#, ALICE));
        assert_eq!(
            execute(&doc.json()).unwrap_err().0,
            "\"amount\" must be a whole number"
        );

        let doc = Doc::new(r#"{"tip":{"to":"500","amount":5}}"#);
        assert_eq!(
            execute(&doc.json()).unwrap_err().0,
            "\"to\" is not a wallet address"
        );

        // Validation comes before authorization, so a caller who is not the owner
        // still gets told what is wrong with the message rather than a refusal they
        // cannot act on.
        let doc = Doc::new(r#"{"store":{"key":"fee"}}"#);
        assert_eq!(
            execute(&doc.json()).unwrap_err().0,
            "\"value\" must be a non-empty string"
        );
    }

    #[test]
    fn zero_is_not_a_tip() {
        let doc = Doc::new(format!(r#"{{"tip":{{"to":"{}","amount":0}}}}"#, ALICE));
        assert_eq!(
            execute(&doc.json()).unwrap_err().0,
            "\"amount\" must be greater than zero"
        );
    }

    #[test]
    fn an_unknown_operation_is_named_in_the_reply() {
        // The keeper's own `action` envelope key must not be read as the operation.
        let doc = Doc::new(r#"{"action":"wasm_execute","explode":{}}"#);
        assert_eq!(
            Doc::reply(execute(&doc.json())),
            r#"{"ok":false,"error":"unknown operation: explode"}"#
        );
        let doc = Doc::new(r#"{"query":"wasm_query","nope":{}}"#);
        assert_eq!(
            Doc::reply(query(&doc.json())),
            r#"{"ok":false,"error":"unknown query: nope"}"#
        );
    }

    #[test]
    fn the_split_remainder_lands_on_the_first_recipient() {
        let legs = plan(250, &[ALICE, BOB, CAROL]).unwrap();
        assert_eq!(
            legs.iter().map(|(_, share)| *share).collect::<Vec<u64>>(),
            vec![84, 83, 83]
        );
        // Dividing a tip three ways must not lose a micron to rounding.
        assert_eq!(legs.iter().map(|(_, share)| *share).sum::<u64>(), 250);

        let legs = plan(7, &[ALICE, BOB]).unwrap();
        assert_eq!(
            legs.iter().map(|(_, share)| *share).collect::<Vec<u64>>(),
            vec![4, 3]
        );
        let legs = plan(1, &[ALICE, BOB]).unwrap();
        assert_eq!(
            legs.iter().map(|(_, share)| *share).collect::<Vec<u64>>(),
            vec![1, 0],
            "a share smaller than the number of recipients is reported, not hidden"
        );
    }

    #[test]
    fn an_ownerless_jar_refuses_before_it_spends_a_call() {
        // Off-chain the host reports no sender and no stored owner, so every money
        // path must refuse once its message checks out, without a transfer.
        let doc = Doc::new(format!(r#"{{"tip":{{"to":"{}","amount":5}}}}"#, ALICE));
        assert_eq!(
            Doc::reply(execute(&doc.json())),
            r#"{"ok":false,"error":"a tip needs a signing account"}"#
        );
        let doc = Doc::new(format!(r#"{{"pay":{{"to":"{}","amount":5}}}}"#, ALICE));
        assert_eq!(
            Doc::reply(execute(&doc.json())),
            r#"{"ok":false,"error":"this jar has no owner record"}"#
        );
        let doc = Doc::new(format!(
            r#"{{"split":{{"to":["{}"],"amount":1000000000000}}}}"#,
            ALICE
        ));
        assert_eq!(
            Doc::reply(execute(&doc.json())),
            r#"{"ok":false,"error":"this jar has no owner record"}"#
        );
        let doc = Doc::new(format!(
            r#"{{"approve":{{"spender":"{}","amount":1}}}}"#,
            ALICE
        ));
        assert_eq!(
            Doc::reply(execute(&doc.json())),
            r#"{"ok":false,"error":"this jar has no owner record"}"#
        );
    }

    #[test]
    fn claim_refuses_an_unsigned_call() {
        // The two-blanks trap: with no signer and no owner record, `sender != owner`
        // is `"" != ""` — false — so an unguarded equality would read as permission
        // and run the pull. An empty sender authorizes nothing.
        let doc = Doc::new(format!(
            r#"{{"claim":{{"from":"{}","to":"{}","amount":5}}}}"#,
            ALICE, BOB
        ));
        assert_eq!(
            Doc::reply(execute(&doc.json())),
            r#"{"ok":false,"error":"a claim needs a signing account"}"#
        );
    }

    #[test]
    fn plan_refuses_a_list_it_cannot_pay() {
        assert_eq!(
            plan(10, &[]).unwrap_err().0,
            "\"to\" must hold at least one address"
        );
        assert_eq!(
            plan(10, &[ALICE, "nope"]).unwrap_err().0,
            "\"to\"[1] is not a wallet address"
        );

        let mut too_many: Vec<String> = Vec::new();
        for index in 0..MAX_SPLIT + 1 {
            too_many.push(format!("mall1{:0>49}", index));
        }
        let refs: Vec<&str> = too_many.iter().map(|s| s.as_str()).collect();
        assert_eq!(
            plan(10, &refs).unwrap_err().0,
            format!("\"to\" holds more than {} addresses", MAX_SPLIT)
        );
        // One fewer is fine, and adds up.
        let refs = refs[..MAX_SPLIT].to_vec();
        let legs = plan(MAX_SPLIT as u64 * 3, &refs).unwrap();
        assert_eq!(
            legs.iter().map(|(_, share)| *share).sum::<u64>(),
            MAX_SPLIT as u64 * 3
        );
    }

    #[test]
    fn config_keys_are_namespaced_and_capped() {
        let doc = Doc::new(r#"{"key":"fee"}"#);
        assert_eq!(config_key(&doc.json()).unwrap(), "cfg:fee");
        let doc = Doc::new(format!(r#"{{"key":"{}"}}"#, "k".repeat(MAX_KEY + 1)));
        assert_eq!(
            config_key(&doc.json()).unwrap_err().0,
            format!("\"key\" is longer than {} bytes", MAX_KEY)
        );
    }
}
