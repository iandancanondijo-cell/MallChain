//! # mallchain-sdk
//!
//! Write a Mallchain contract in Rust, compile it with
//! `cargo build --target wasm32-unknown-unknown`, and load it into `x/wasm`.
//!
//! This crate has no third-party dependencies on purpose. A contract runs in an
//! interpreter that charges gas on every function call and cannot exceed 256 KiB
//! of code, and its behaviour has to be reviewable by whoever audits a payout.
//! Pulling in `serde` and `syn` would add megabytes of macro-generated code and
//! hundreds of metered calls to parse a message that is a few dozen bytes.
//! Everything needed is here: a bump heap, the host bindings, a JSON reader and a
//! JSON writer.
//!
//! ## The calling convention
//!
//! A contract must export exactly these things ([`contract!`] emits the allocator
//! and the three entry points; rustc exports `memory`):
//!
//! | export                                   | purpose |
//! |------------------------------------------|---------|
//! | `memory`                                 | the linear memory the host reads and writes |
//! | `allocate(size: i32) -> i32`             | the host's only way to get space inside this contract |
//! | `_instantiate(msg_ptr, msg_len) -> i32`  | called by `InstantiateContract` |
//! | `_execute(msg_ptr, msg_len) -> i32`      | called by `ExecuteContract` |
//! | `_query(msg_ptr, msg_len) -> i32`        | called by `QueryContract`, with a read-only host |
//!
//! Input arrives as a **raw** `(ptr, len)` pair: the host calls `allocate` for
//! exactly `len(msg)` bytes, writes the JSON there, and passes both numbers.
//!
//! A result is a **region**: a pointer to a 4-byte little-endian length followed
//! by that many bytes of UTF-8 JSON. Returning `0` means "no result". Regions are
//! also how the host hands values *back* to a contract (`storage_get`, `sender`,
//! `contract_address`), which is why `allocate` has to be a real allocator and not
//! a stub.
//!
//! ## Host functions
//!
//! The thirteen `env` imports are declared once, in [`host::abi`], with the
//! signatures `x/wasm/keeper/host.go` actually registers. Call the safe wrappers
//! in [`host`] rather than those directly — they do the pointer maths and the
//! region decode.
//!
//! ## Failure semantics
//!
//! There is no revert. A handler that returns `Err(failure)` still completes: the
//! caller receives `{"ok":false,"error":"..."}`, and anything the contract wrote to
//! storage beforehand stays written. So write last — validate the whole message,
//! make the token moves, then persist state. A panic is the opposite: it traps, the
//! message fails, and the keeper's branched store discards the writes.
//!
//! ```ignore
//! mallchain_sdk::contract! {
//!     instantiate: instantiate,
//!     execute: execute,
//!     query: query,
//! }
//!
//! fn execute(msg: &Json) -> Outcome {
//!     let (op, body) = match msg.operation() {
//!         Some(op) => op,
//!         None => return Ok(Reply::fail("no operation in message").finish()),
//!     };
//!     match op {
//!         "pay" => {
//!             let to = body.str_field("to")?;
//!             let amount = body.u64_field("amount")?;
//!             if host::send(to, amount) {
//!                 Ok(Reply::ok().str("to", to).u64("paid", amount).finish())
//!             } else {
//!                 Ok(Reply::fail("transfer refused").finish())
//!             }
//!         }
//!         other => Ok(Reply::fail(other).finish()),
//!     }
//! }
//! ```

#![no_std]

extern crate alloc;

use alloc::string::{String, ToString};
use alloc::vec::Vec;
use core::cell::UnsafeCell;
use core::sync::atomic::{AtomicU32, Ordering};

// ---------------------------------------------------------------------------
// Heap
// ---------------------------------------------------------------------------

/// Bytes of linear memory reserved for the contract's heap. It lives in `.bss`, so
/// it costs nothing against `MaxWasmCodeSize`.
pub const HEAP_BYTES: u32 = 64 * 1024;

#[repr(align(16))]
struct Heap(UnsafeCell<[u8; HEAP_BYTES as usize]>);

// A wasm module is single-threaded, and `WasmVM.call` instantiates a fresh module
// for every entry-point invocation, so the heap needs neither locking nor reset.
unsafe impl Sync for Heap {}

static HEAP: Heap = Heap(UnsafeCell::new([0; HEAP_BYTES as usize]));

/// First free byte. Zero means "not initialised yet", because the heap's address
/// is only known once the module has been linked and loaded.
static NEXT: AtomicU32 = AtomicU32::new(0);

/// Address the ABI sees as the start of this heap.
///
/// On-chain that is the linear-memory address rustc linked `HEAP` at. Off-chain it
/// cannot be: the same static sits somewhere in a 64-bit process, and the ABI's
/// pointers are `u32`, so the host model treats them as offsets into the array from
/// a base of 1. Every conversion between the two goes through [`heap_addr`], which
/// means the arithmetic under test is the arithmetic that runs on chain — and base
/// 1 keeps `0` free for the ABI's "no value".
#[cfg(target_arch = "wasm32")]
#[inline]
fn heap_base() -> u32 {
    unsafe { (*HEAP.0.get()).as_ptr() as u32 }
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn heap_base() -> u32 {
    1
}

/// One past the last byte the ABI may hand out.
#[inline]
fn heap_end() -> u32 {
    #[cfg(target_arch = "wasm32")]
    {
        heap_base() + HEAP_BYTES
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        HEAP_BYTES
    }
}

/// Turn an ABI pointer into a real one. The subtraction is what makes the host
/// model work, and is an identity on-chain where the two are the same number.
///
/// # Safety
/// `ptr` must be inside the heap; callers check it through [`copy_out`] or have
/// just received it from [`reserve`].
#[inline]
unsafe fn heap_addr(ptr: u32) -> *mut u8 {
    (*HEAP.0.get()).as_mut_ptr().add((ptr - heap_base()) as usize)
}

/// Out of heap is a trap, not a null pointer. The host writes straight into
/// whatever `allocate` returns, so a zero would corrupt the first bytes of linear
/// memory instead of failing the call.
fn exhausted() -> ! {
    #[cfg(target_arch = "wasm32")]
    {
        core::arch::wasm32::unreachable()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        panic!("contract heap exhausted")
    }
}

/// Bump the cursor by `size` bytes aligned to `align`, returning an ABI pointer.
///
/// The compare-and-set loop is for the host, where `cargo test` runs cases in
/// parallel threads against one static heap; on chain a module is single-threaded
/// and the loop never spins more than once.
fn reserve(size: u32, align: u32) -> u32 {
    let a = u64::from(align.max(1));
    let limit = u64::from(heap_end());
    let mut current = NEXT.load(Ordering::Relaxed);
    loop {
        let start = if current == 0 { heap_base() } else { current };
        let aligned = (u64::from(start) + a - 1) / a * a;
        let next = aligned + u64::from(size);
        if next > limit {
            exhausted();
        }
        match NEXT.compare_exchange(
            current,
            next as u32,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => return aligned as u32,
            Err(seen) => current = seen,
        }
    }
}

/// The allocator behind the `allocate` export, so a region the host writes can
/// never land inside memory the contract is using.
pub fn allocate(size: u32) -> u32 {
    reserve(size, 8)
}

/// A byte slice's address in ABI form.
///
/// On-chain that is the pointer itself. Off-chain the stub `host::abi` ignores its
/// arguments, so the placeholder avoids truncating a 64-bit host pointer.
#[cfg(target_arch = "wasm32")]
#[inline]
fn abi_ptr(bytes: &[u8]) -> u32 {
    bytes.as_ptr() as u32
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn abi_ptr(bytes: &[u8]) -> u32 {
    let _ = bytes;
    0
}

#[cfg(target_arch = "wasm32")]
mod bump {
    use super::reserve;
    use core::alloc::{GlobalAlloc, Layout};

    /// Every Rust `Vec` in a contract comes out of the same bump heap as the
    /// regions the host writes, so neither can overwrite the other.
    pub struct Bump;

    unsafe impl GlobalAlloc for Bump {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            super::heap_addr(reserve(layout.size() as u32, layout.align() as u32))
        }

        // Space is never reused. An execution that allocates more than `HEAP_BYTES` in
        // total traps, so keep loops that allocate bounded.
        unsafe fn dealloc(&self, _ptr: *mut u8, _layout: Layout) {}
    }
}

/// Only on-chain. Off-chain this crate is linked into a host test binary that has
/// a real process heap, and taking it over with a 64 KiB static would exhaust it
/// mid-harness — so `cargo test` runs on the platform allocator, and the SDK's own
/// `allocate`/region path still exercises the model heap through `heap_addr`.
#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOCATOR: bump::Bump = bump::Bump;

/// Borrow `len` bytes of linear memory. The range is checked against this module's
/// own heap, so a hostile or buggy host cannot make a contract read outside the
/// memory `allocate` handed out. The reference lives as long as the execution,
/// which is as long as the memory does.
fn copy_out(ptr: u32, len: u32) -> Option<&'static [u8]> {
    let end = u64::from(ptr).checked_add(u64::from(len))?;
    if u64::from(ptr) < u64::from(heap_base()) || end > u64::from(heap_end()) {
        return None;
    }
    // SAFETY: the range lies inside HEAP and nothing else writes it while Rust
    // code holds a reference to it.
    Some(unsafe { core::slice::from_raw_parts(heap_addr(ptr) as *const u8, len as usize) })
}

/// Write `bytes` at an ABI pointer, which must be inside the heap. This is what the
/// host would do for a region; the SDK needs it to lay out its own replies and to
/// stage a test message.
fn write_at(ptr: u32, bytes: &[u8]) {
    // SAFETY: callers pass pointers from `allocate`, or have bounds-checked them.
    unsafe { core::ptr::copy_nonoverlapping(bytes.as_ptr(), heap_addr(ptr), bytes.len()) }
}

// ---------------------------------------------------------------------------
// Host interface
// ---------------------------------------------------------------------------

/// The chain functions a contract can call, plus the region codec they share.
pub mod host {
    use super::{abi_ptr, allocate, copy_out, String, Vec};

    /// The `env` module exactly as `x/wasm/keeper/host.go` registers it. All three
    /// declarations of this ABI — this one, the Go table, and the in-app
    /// inspector's copy in `mallchain-os-v14/src/services/wasmInspect.ts` — are
    /// pinned to each other by `TestEveryABIDeclarationAgrees`, so a signature
    /// that drifts anywhere in the stack fails the suite.
    ///
    /// `#[link]` goes on the `extern` block rather than on a module around it: on a
    /// module it is ignored, and the imports then fail to link. `#[allow(dead_code)]`
    /// because a contract that never calls `db_read` should not warn about a
    /// declaration that documents the ABI.
    #[cfg(target_arch = "wasm32")]
    pub(crate) mod abi {
        #![allow(dead_code)]

        #[link(wasm_import_module = "env")]
        extern "C" {
            pub fn db_read(key_ptr: u32, key_len: u32) -> u32;
            pub fn storage_get(key_ptr: u32, key_len: u32) -> u32;
            pub fn db_write(key_ptr: u32, key_len: u32, val_ptr: u32, val_len: u32);
            pub fn storage_set(key_ptr: u32, key_len: u32, val_ptr: u32, val_len: u32) -> u32;
            pub fn get_balance(addr_ptr: u32, addr_len: u32) -> u64;
            pub fn mgp20_balance(address_ptr: u32, address_len: u32) -> u64;
            pub fn transfer(to_ptr: u32, to_len: u32, amount: u64) -> u32;
            pub fn mgp20_transfer(to_ptr: u32, to_len: u32, amount: u64) -> u32;
            pub fn mgp20_approve(spender_ptr: u32, spender_len: u32, amount: u64) -> u32;
            pub fn mgp20_transfer_from(
                owner_ptr: u32,
                owner_len: u32,
                to_ptr: u32,
                to_len: u32,
                amount: u64,
            ) -> u32;
            pub fn mgp20_allowance(owner_ptr: u32, owner_len: u32) -> u64;
            pub fn get_sender() -> u32;
            pub fn get_contract_address() -> u32;
        }
    }

    /// Off-chain the same functions report "nothing there, everything refused", so
    /// `cargo test` can exercise a contract's parsing and control flow on the host.
    /// Token and storage behaviour belongs to the Go suite in `x/wasm/keeper`, which
    /// runs the real host against a real keeper.
    #[cfg(not(target_arch = "wasm32"))]
    #[allow(dead_code)]
    pub(crate) mod abi {
        pub unsafe fn db_read(_key_ptr: u32, _key_len: u32) -> u32 {
            0
        }
        pub unsafe fn storage_get(_key_ptr: u32, _key_len: u32) -> u32 {
            0
        }
        pub unsafe fn db_write(_key_ptr: u32, _key_len: u32, _val_ptr: u32, _val_len: u32) {}
        pub unsafe fn storage_set(
            _key_ptr: u32,
            _key_len: u32,
            _val_ptr: u32,
            _val_len: u32,
        ) -> u32 {
            1
        }
        pub unsafe fn get_balance(_addr_ptr: u32, _addr_len: u32) -> u64 {
            0
        }
        pub unsafe fn mgp20_balance(_address_ptr: u32, _address_len: u32) -> u64 {
            0
        }
        pub unsafe fn transfer(_to_ptr: u32, _to_len: u32, _amount: u64) -> u32 {
            1
        }
        pub unsafe fn mgp20_transfer(_to_ptr: u32, _to_len: u32, _amount: u64) -> u32 {
            1
        }
        pub unsafe fn mgp20_approve(_spender_ptr: u32, _spender_len: u32, _amount: u64) -> u32 {
            1
        }
        pub unsafe fn mgp20_transfer_from(
            _owner_ptr: u32,
            _owner_len: u32,
            _to_ptr: u32,
            _to_len: u32,
            _amount: u64,
        ) -> u32 {
            1
        }
        pub unsafe fn mgp20_allowance(_owner_ptr: u32, _owner_len: u32) -> u64 {
            0
        }
        pub unsafe fn get_sender() -> u32 {
            0
        }
        pub unsafe fn get_contract_address() -> u32 {
            0
        }
    }

    /// Lay `payload` out as a region (4-byte little-endian length, then the bytes)
    /// and return its pointer. This is what an entry point returns.
    pub fn region(payload: &[u8]) -> u32 {
        let head = allocate(4 + payload.len() as u32);
        super::write_at(head, &payload.len().to_le_bytes());
        super::write_at(head + 4, payload);
        head
    }

    /// Read back a region the host returned. `0` is the documented "no value".
    fn take(head: u32) -> Option<Vec<u8>> {
        if head == 0 {
            return None;
        }
        let first = copy_out(head, 4)?;
        let len = u32::from_le_bytes([first[0], first[1], first[2], first[3]]);
        Some(Vec::from(copy_out(head.checked_add(4)?, len)?))
    }

    fn take_str(head: u32) -> Option<String> {
        Some(String::from_utf8_lossy(&take(head)?).into_owned())
    }

    // --- contract state, namespaced by the contract's own address ---

    /// `storage_get` / `db_read`. `None` means the key was never written.
    pub fn get(key: &str) -> Option<Vec<u8>> {
        take(unsafe { abi::storage_get(abi_ptr(key.as_bytes()), key.len() as u32) })
    }

    /// `storage_set` — the writing form that reports back. `false` means a bad
    /// pointer, or that this is a query and the host refused to write.
    pub fn set(key: &str, value: &[u8]) -> bool {
        unsafe {
            abi::storage_set(
                abi_ptr(key.as_bytes()),
                key.len() as u32,
                abi_ptr(value),
                value.len() as u32,
            ) == 0
        }
    }

    /// `db_write`, kept because existing contracts use it. It reports nothing,
    /// which is the whole reason `storage_set` exists — prefer [`set`].
    pub fn write(key: &str, value: &[u8]) {
        unsafe {
            abi::db_write(
                abi_ptr(key.as_bytes()),
                key.len() as u32,
                abi_ptr(value),
                value.len() as u32,
            )
        }
    }

    /// Read state written by [`set_u64`] — 8 little-endian bytes, the same encoding
    /// regions use. An unset or malformed value reads as `0`.
    pub fn get_u64(key: &str) -> u64 {
        match get(key) {
            Some(bytes) if bytes.len() == 8 => u64::from_le_bytes([
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            ]),
            _ => 0,
        }
    }

    /// Store a counter as 8 bytes, so a total stays comparable against the balance
    /// the host reports instead of against a decimal string.
    pub fn set_u64(key: &str, value: u64) -> bool {
        set(key, &value.to_le_bytes())
    }

    // --- MGP-20 (MLCNS) through x/wasmbridge ---

    /// `mgp20_balance` / `get_balance`. The host reports an unreadable address as
    /// `0`, so a zero here means "nothing, or not a wallet".
    pub fn balance(address: &str) -> u64 {
        unsafe { abi::mgp20_balance(abi_ptr(address.as_bytes()), address.len() as u32) }
    }

    /// `mgp20_transfer`: pay from this contract's own balance. `false` when the
    /// bridge refused (short balance, bad address) or during a read-only query.
    pub fn send(to: &str, amount: u64) -> bool {
        unsafe { abi::mgp20_transfer(abi_ptr(to.as_bytes()), to.len() as u32, amount) == 0 }
    }

    /// `mgp20_approve`: let `spender` pull up to `amount` from this contract.
    pub fn allow(spender: &str, amount: u64) -> bool {
        unsafe { abi::mgp20_approve(abi_ptr(spender.as_bytes()), spender.len() as u32, amount) == 0 }
    }

    /// `mgp20_transfer_from`: take up to `amount` from an owner's allowance to this
    /// contract and pay it to `to`. The spender is always this contract, so an owner
    /// who never approved it cannot be drained by name.
    pub fn pull(owner: &str, to: &str, amount: u64) -> bool {
        unsafe {
            abi::mgp20_transfer_from(
                abi_ptr(owner.as_bytes()),
                owner.len() as u32,
                abi_ptr(to.as_bytes()),
                to.len() as u32,
                amount,
            ) == 0
        }
    }

    /// `mgp20_allowance`: how much `owner` has approved this contract to pull.
    pub fn allowance(owner: &str) -> u64 {
        unsafe { abi::mgp20_allowance(abi_ptr(owner.as_bytes()), owner.len() as u32) }
    }

    // --- identity ---

    /// `get_sender`: whoever signed the transaction driving this call. A query has
    /// no signer, so it is empty there.
    pub fn sender() -> String {
        take_str(unsafe { abi::get_sender() }).unwrap_or_default()
    }

    /// `get_contract_address`: this contract's own bech32 address — the account that
    /// holds the tokens the functions above move.
    pub fn contract_address() -> String {
        take_str(unsafe { abi::get_contract_address() }).unwrap_or_default()
    }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/// A handler's failure message, rendered as `{"ok":false,"error":"..."}`.
#[derive(Debug, Clone)]
pub struct Failure(pub String);

impl Failure {
    pub fn new(message: impl Into<String>) -> Self {
        Failure(message.into())
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Failure(String::from(message))
    }
}

impl From<json::Error> for Failure {
    fn from(error: json::Error) -> Self {
        Failure(error.to_string())
    }
}

/// What an entry-point handler returns: JSON bytes to hand back, or a failure.
pub type Outcome = Result<Vec<u8>, Failure>;

/// Bridge one exported entry point to a Rust handler.
///
/// The `(msg_ptr, msg_len)` pair is the raw message the host allocated, not a
/// region — reading it as one would treat four length bytes as the start of the
/// JSON, which is corruption rather than a crash.
pub fn invoke<F>(msg_ptr: u32, msg_len: u32, handler: F) -> u32
where
    F: FnOnce(&json::Json) -> Outcome,
{
    let body = copy_out(msg_ptr, msg_len).unwrap_or(&[]);
    let text = core::str::from_utf8(body).unwrap_or("");
    match json::parse(text.as_bytes()) {
        Ok(parsed) => match handler(&parsed) {
            Ok(reply) => host::region(&reply),
            Err(failure) => host::region(&json::Reply::fail(&failure.0).finish()),
        },
        Err(error) => host::region(&json::Reply::fail(&error.to_string()).finish()),
    }
}

/// Emit the exports a Mallchain contract must have, wired to three handlers of
/// type `fn(&Json) -> Outcome`. See the crate docs for the convention.
#[macro_export]
macro_rules! contract {
    (
        instantiate: $init:path,
        execute: $exec:path,
        query: $query:path,
    ) => {
        /// The host allocates every byte it writes into this contract — the
        /// entry-point message and each region a host function returns — through
        /// this export, so it has to be the SDK's heap and not a stub.
        #[no_mangle]
        pub extern "C" fn allocate(size: u32) -> u32 {
            $crate::allocate(size)
        }

        #[no_mangle]
        pub extern "C" fn _instantiate(msg_ptr: u32, msg_len: u32) -> u32 {
            $crate::invoke(msg_ptr, msg_len, $init)
        }

        #[no_mangle]
        pub extern "C" fn _execute(msg_ptr: u32, msg_len: u32) -> u32 {
            $crate::invoke(msg_ptr, msg_len, $exec)
        }

        #[no_mangle]
        pub extern "C" fn _query(msg_ptr: u32, msg_len: u32) -> u32 {
            $crate::invoke(msg_ptr, msg_len, $query)
        }
    };
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

/// A small JSON reader and writer.
///
/// Numbers keep their source token and convert only when asked, so a contract
/// reads `1000` rather than the `1000.0000000000001` a float round trip gives.
/// Amounts on this chain are `u64`; anything that is not an unsigned integer is a
/// validation error, never a silent truncation.
pub mod json {
    use alloc::format;
    use alloc::string::String;
    use alloc::vec::Vec;
    use core::fmt;

    use super::Failure;

    /// Parsed JSON. Strings are owned because unescaping `\"` and `\uXXXX` cannot
    /// be zero-copy.
    #[derive(Debug, PartialEq)]
    pub enum Json<'a> {
        Null,
        Bool(bool),
        Number(&'a str),
        String(String),
        Array(Vec<Json<'a>>),
        Object(Vec<(&'a str, Json<'a>)>),
    }

    /// Where a document stopped making sense.
    #[derive(Debug, PartialEq, Eq)]
    pub struct Error {
        pub message: &'static str,
        pub position: usize,
    }

    impl Error {
        fn at(message: &'static str, position: usize) -> Self {
            Error {
                message,
                position,
            }
        }
    }

    impl fmt::Display for Error {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "{} (at byte {})", self.message, self.position)
        }
    }

    /// Depth cap, so a message of ten thousand `[` characters is a clean refusal
    /// rather than a shadow-stack overflow.
    const MAX_DEPTH: usize = 32;

    struct Reader<'a> {
        src: &'a [u8],
        at: usize,
        depth: usize,
    }

    impl<'a> Reader<'a> {
        fn skip_space(&mut self) {
            while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
                self.at += 1;
            }
        }

        fn peek(&self) -> Option<u8> {
            self.src.get(self.at).copied()
        }

        fn expect(&mut self, byte: u8) -> Result<(), Error> {
            if self.peek() == Some(byte) {
                self.at += 1;
                Ok(())
            } else {
                Err(Error::at("unexpected character", self.at))
            }
        }

        fn literal(&mut self, word: &str) -> Result<(), Error> {
            if self.src[self.at..].starts_with(word.as_bytes()) {
                self.at += word.len();
                Ok(())
            } else {
                Err(Error::at("malformed literal", self.at))
            }
        }

        fn value(&mut self) -> Result<Json<'a>, Error> {
            self.skip_space();
            match self.peek().ok_or(Error::at("unexpected end of input", self.at))? {
                b'{' => self.object(),
                b'[' => self.array(),
                b'"' => Ok(Json::String(self.string()?)),
                b't' => {
                    self.literal("true")?;
                    Ok(Json::Bool(true))
                }
                b'f' => {
                    self.literal("false")?;
                    Ok(Json::Bool(false))
                }
                b'n' => {
                    self.literal("null")?;
                    Ok(Json::Null)
                }
                b'-' | b'0'..=b'9' => Ok(Json::Number(self.number()?)),
                _ => Err(Error::at("unexpected character", self.at)),
            }
        }

        /// An object key, as its raw source span between the quotes. A key that
        /// contained escapes therefore never matches a lookup, which is the right
        /// outcome for a field name this contract did not define.
        fn key(&mut self) -> Result<&'a str, Error> {
            let open = self.at;
            self.string()?;
            let span = self
                .src
                .get(open + 1..self.at.saturating_sub(1))
                .ok_or(Error::at("malformed key", open))?;
            core::str::from_utf8(span).map_err(|_| Error::at("invalid utf-8 in key", open))
        }

        fn object(&mut self) -> Result<Json<'a>, Error> {
            self.enter(b'{')?;
            let mut fields = Vec::new();
            self.skip_space();
            if self.peek() == Some(b'}') {
                self.at += 1;
                self.depth -= 1;
                return Ok(Json::Object(fields));
            }
            loop {
                self.skip_space();
                let key = self.key()?;
                self.skip_space();
                self.expect(b':')?;
                let value = self.value()?;
                fields.push((key, value));
                self.skip_space();
                match self.peek() {
                    Some(b',') => self.at += 1,
                    Some(b'}') => {
                        self.at += 1;
                        self.depth -= 1;
                        return Ok(Json::Object(fields));
                    }
                    _ => return Err(Error::at("expected , or }", self.at)),
                }
            }
        }

        fn array(&mut self) -> Result<Json<'a>, Error> {
            self.enter(b'[')?;
            let mut items = Vec::new();
            self.skip_space();
            if self.peek() == Some(b']') {
                self.at += 1;
                self.depth -= 1;
                return Ok(Json::Array(items));
            }
            loop {
                items.push(self.value()?);
                self.skip_space();
                match self.peek() {
                    Some(b',') => self.at += 1,
                    Some(b']') => {
                        self.at += 1;
                        self.depth -= 1;
                        return Ok(Json::Array(items));
                    }
                    _ => return Err(Error::at("expected , or ]", self.at)),
                }
            }
        }

        fn enter(&mut self, open: u8) -> Result<(), Error> {
            if self.depth >= MAX_DEPTH {
                return Err(Error::at("nested too deeply", self.at));
            }
            self.depth += 1;
            self.expect(open)
        }

        fn string(&mut self) -> Result<String, Error> {
            self.expect(b'"')?;
            let mut out = String::new();
            loop {
                let byte = *self
                    .src
                    .get(self.at)
                    .ok_or(Error::at("unterminated string", self.at))?;
                self.at += 1;
                match byte {
                    b'"' => return Ok(out),
                    b'\\' => {
                        let esc = *self
                            .src
                            .get(self.at)
                            .ok_or(Error::at("unterminated escape", self.at))?;
                        self.at += 1;
                        match esc {
                            b'"' => out.push('"'),
                            b'\\' => out.push('\\'),
                            b'/' => out.push('/'),
                            b'b' => out.push('\u{8}'),
                            b'f' => out.push('\u{c}'),
                            b'n' => out.push('\n'),
                            b'r' => out.push('\r'),
                            b't' => out.push('\t'),
                            b'u' => out.push(self.unicode_escape()?),
                            _ => return Err(Error::at("unknown escape", self.at - 1)),
                        }
                    }
                    // The grammar rejects bare control characters.
                    0x00..=0x1f => {
                        return Err(Error::at("control character in string", self.at - 1))
                    }
                    _ => {
                        // Copy the whole UTF-8 sequence at once; decoding byte by
                        // byte would need a decoder this reader does not want.
                        let rest = &self.src[self.at - 1..];
                        let len = utf8_len(byte);
                        if len == 0 || rest.len() < len {
                            return Err(Error::at("invalid utf-8", self.at - 1));
                        }
                        out.push_str(core::str::from_utf8(&rest[..len]).map_err(|_| {
                            Error::at("invalid utf-8", self.at - 1)
                        })?);
                        self.at += len - 1;
                    }
                }
            }
        }

        fn unicode_escape(&mut self) -> Result<char, Error> {
            let code = self.hex4()?;
            if (0xd800..0xdc00).contains(&code) {
                if !self.src[self.at..].starts_with(b"\\u") {
                    return Err(Error::at("lone high surrogate", self.at));
                }
                self.at += 2;
                let low = self.hex4()?;
                if !(0xdc00..0xe000).contains(&low) {
                    return Err(Error::at("expected a low surrogate", self.at));
                }
                let combined = 0x1_0000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                return char::from_u32(combined).ok_or(Error::at("bad surrogate pair", self.at));
            }
            if (0xdc00..0xe000).contains(&code) {
                return Err(Error::at("lone low surrogate", self.at));
            }
            char::from_u32(code).ok_or(Error::at("invalid code point", self.at))
        }

        fn hex4(&mut self) -> Result<u32, Error> {
            let end = self.at + 4;
            let digits = self
                .src
                .get(self.at..end)
                .ok_or(Error::at("truncated \\u escape", self.at))?;
            let mut value: u32 = 0;
            for byte in digits {
                let digit = match byte {
                    b'0'..=b'9' => byte - b'0',
                    b'a'..=b'f' => byte - b'a' + 10,
                    b'A'..=b'F' => byte - b'A' + 10,
                    _ => return Err(Error::at("bad hex digit", self.at)),
                };
                value = value * 16 + u32::from(digit);
            }
            self.at = end;
            Ok(value)
        }

        /// `int [frac] [exp]` per the JSON grammar, returned as its source token so
        /// `as_u64` can decide whether the number is an integer at all.
        fn number(&mut self) -> Result<&'a str, Error> {
            let start = self.at;
            if self.peek() == Some(b'-') {
                self.at += 1;
            }
            match self.peek() {
                Some(b'0') => self.at += 1,
                Some(b'1'..=b'9') => self.digits()?,
                _ => return Err(Error::at("malformed number", self.at)),
            }
            if self.peek() == Some(b'.') {
                self.at += 1;
                self.digits()?;
            }
            if matches!(self.peek(), Some(b'e' | b'E')) {
                self.at += 1;
                if matches!(self.peek(), Some(b'+' | b'-')) {
                    self.at += 1;
                }
                self.digits()?;
            }
            core::str::from_utf8(&self.src[start..self.at])
                .map_err(|_| Error::at("invalid utf-8 in number", start))
        }

        fn digits(&mut self) -> Result<(), Error> {
            let start = self.at;
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.at += 1;
            }
            if self.at == start {
                return Err(Error::at("expected digits", start));
            }
            Ok(())
        }
    }

    /// Parse a complete JSON document.
    pub fn parse(src: &[u8]) -> Result<Json<'_>, Error> {
        let mut reader = Reader {
            src,
            at: 0,
            depth: 0,
        };
        let value = reader.value()?;
        reader.skip_space();
        if reader.at != src.len() {
            return Err(Error::at("trailing characters", reader.at));
        }
        Ok(value)
    }

    fn utf8_len(first: u8) -> usize {
        match first {
            0x00..=0x7f => 1,
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            _ => 0,
        }
    }

    /// Append `text` to `out` as a JSON string literal.
    fn escape_into(out: &mut Vec<u8>, text: &str) {
        out.push(b'"');
        for byte in text.as_bytes() {
            match byte {
                b'"' => out.extend_from_slice(b"\\\""),
                b'\\' => out.extend_from_slice(b"\\\\"),
                b'\n' => out.extend_from_slice(b"\\n"),
                b'\r' => out.extend_from_slice(b"\\r"),
                b'\t' => out.extend_from_slice(b"\\t"),
                0x00..=0x1f => out.extend_from_slice(format!("\\u{:04x}", byte).as_bytes()),
                _ => out.push(*byte),
            }
        }
        out.push(b'"');
    }

    /// Write `value` as a JSON integer without going through `core::fmt`, which
    /// would add both code size and metered calls to every reply.
    fn u64_into(out: &mut Vec<u8>, value: u64) {
        let mut digits = [0u8; 20];
        let mut i = digits.len();
        let mut n = value;
        loop {
            i -= 1;
            digits[i] = b'0' + (n % 10) as u8;
            n /= 10;
            if n == 0 {
                break;
            }
        }
        out.extend_from_slice(&digits[i..]);
    }

    impl<'a> Json<'a> {
        pub fn get(&self, key: &str) -> Option<&Json<'a>> {
            match self {
                Json::Object(fields) => fields
                    .iter()
                    .find(|(name, _)| *name == key)
                    .map(|(_, value)| value),
                _ => None,
            }
        }

        /// The operation a message is asking for.
        ///
        /// `x/wasm`'s keeper reserves `action` and `gas_limit` on the execute
        /// envelope and `query` on the query envelope before the message reaches the
        /// contract, so a contract's own operation names necessarily sit beside
        /// them. Skipping the envelope keys is what lets one handler table serve both
        /// paths, and makes `{"pay":{...}}` and
        /// `{"action":"wasm_execute","pay":{...}}` the same request.
        pub fn operation(&self) -> Option<(&'a str, &Json<'a>)> {
            const ENVELOPE: [&str; 3] = ["action", "query", "gas_limit"];
            match self {
                Json::Object(fields) => fields
                    .iter()
                    .find(|(name, _)| !ENVELOPE.contains(name))
                    .map(|(name, value)| (*name, value)),
                _ => None,
            }
        }

        pub fn as_str(&self) -> Option<&str> {
            match self {
                Json::String(text) => Some(text),
                _ => None,
            }
        }

        pub fn as_bool(&self) -> Option<bool> {
            match self {
                Json::Bool(value) => Some(*value),
                _ => None,
            }
        }

        pub fn as_array(&self) -> Option<&[Json<'a>]> {
            match self {
                Json::Array(items) => Some(items),
                _ => None,
            }
        }

        /// An unsigned integer, exactly as written. `1.5`, `-1` and `1e3` are
        /// refused rather than rounded.
        pub fn as_u64(&self) -> Option<u64> {
            let digits = match self {
                Json::Number(token) => *token,
                _ => return None,
            };
            if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let mut value: u64 = 0;
            for byte in digits.bytes() {
                value = value.checked_mul(10)?.checked_add(u64::from(byte - b'0'))?;
            }
            Some(value)
        }

        /// `{"field":"value"}` as a `&str`, with a message naming the field.
        pub fn str_field(&self, key: &str) -> Result<&str, Failure> {
            self.get(key)
                .and_then(Json::as_str)
                .filter(|text| !text.is_empty())
                .ok_or_else(|| Failure::new(format!("\"{}\" must be a non-empty string", key)))
        }

        /// `{"field":123}` as a `u64`, with a message naming the field.
        pub fn u64_field(&self, key: &str) -> Result<u64, Failure> {
            self.get(key)
                .and_then(Json::as_u64)
                .ok_or_else(|| Failure::new(format!("\"{}\" must be a whole number", key)))
        }

        /// `{"field":["a","b"]}` as string items, with a message naming the field.
        pub fn str_list(&self, key: &str) -> Result<Vec<&str>, Failure> {
            let items = self
                .get(key)
                .and_then(Json::as_array)
                .ok_or_else(|| Failure::new(format!("\"{}\" must be an array", key)))?;
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(
                    item.as_str()
                        .filter(|text| !text.is_empty())
                        .ok_or_else(|| {
                            Failure::new(format!("\"{}\" must hold strings", key))
                        })?,
                );
            }
            Ok(out)
        }
    }

    /// Builds a JSON object reply field by field.
    ///
    /// Every reply starts with `ok`, so a caller can branch on success without
    /// knowing the operation: `{"ok":true,...}` or `{"ok":false,"error":"..."}`.
    /// Nested objects and array items carry no `ok` — they start empty, and the
    /// first field written to one must not be preceded by a comma.
    pub struct Reply {
        out: Vec<u8>,
        empty: bool,
    }

    impl Reply {
        pub fn ok() -> Self {
            let mut out = Vec::with_capacity(96);
            out.extend_from_slice(br#"{"ok":true"#);
            Reply {
                out,
                empty: false,
            }
        }

        /// `{"ok":false,"error":"..."}` — still needs [`finish`] to close.
        pub fn fail(message: &str) -> Self {
            let mut out = Vec::with_capacity(64);
            out.extend_from_slice(br#"{"ok":false,"error":"#);
            escape_into(&mut out, message);
            Reply {
                out,
                empty: false,
            }
        }

        /// A nested object under `key` has no `ok` of its own.
        fn open() -> Self {
            Reply {
                out: Vec::from(&b"{"[..]),
                empty: true,
            }
        }

        fn key(&mut self, name: &str) {
            if !self.empty {
                self.out.push(b',');
            }
            self.empty = false;
            escape_into(&mut self.out, name);
            self.out.push(b':');
        }

        pub fn str(mut self, key: &str, value: &str) -> Self {
            self.key(key);
            escape_into(&mut self.out, value);
            self
        }

        pub fn u64(mut self, key: &str, value: u64) -> Self {
            self.key(key);
            u64_into(&mut self.out, value);
            self
        }

        pub fn bool(mut self, key: &str, value: bool) -> Self {
            self.key(key);
            self.out.extend_from_slice(if value { b"true" } else { b"false" });
            self
        }

        pub fn null(mut self, key: &str) -> Self {
            self.key(key);
            self.out.extend_from_slice(b"null");
            self
        }

        /// `{"key":["a","b"]}`.
        pub fn str_array(mut self, key: &str, items: &[&str]) -> Self {
            self.key(key);
            self.out.push(b'[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    self.out.push(b',');
                }
                escape_into(&mut self.out, item);
            }
            self.out.push(b']');
            self
        }

        /// `{"key":{...}}` — the closure fills the nested object.
        pub fn object<F: FnOnce(Reply) -> Reply>(mut self, key: &str, build: F) -> Self {
            self.key(key);
            let nested = build(Reply::open()).finish();
            self.out.extend_from_slice(&nested);
            self
        }

        /// `{"key":[{"to":"a","amount":3}, ...]}`.
        pub fn array_of<F: FnMut(usize, Reply) -> Reply>(
            mut self,
            key: &str,
            len: usize,
            mut build: F,
        ) -> Self {
            self.key(key);
            self.out.push(b'[');
            for i in 0..len {
                if i > 0 {
                    self.out.push(b',');
                }
                let item = build(i, Reply::open()).finish();
                self.out.extend_from_slice(&item);
            }
            self.out.push(b']');
            self
        }

        /// Close the object.
        pub fn finish(mut self) -> Vec<u8> {
            self.out.push(b'}');
            self.out
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// The reply as text, for assertions.
        fn text(reply: Reply) -> String {
            String::from_utf8(reply.finish()).unwrap()
        }

        #[test]
        fn reads_a_flat_object() {
            let value = parse(br#"{"to":"mall1abc","amount":1234,"last":false}"#).unwrap();
            assert_eq!(value.get("to").unwrap().as_str(), Some("mall1abc"));
            assert_eq!(value.get("amount").unwrap().as_u64(), Some(1234));
            assert_eq!(value.get("last").unwrap().as_bool(), Some(false));
            assert!(value.get("missing").is_none());
            assert_eq!(value.get("amount").unwrap().as_str(), None);
        }

        #[test]
        fn numbers_keep_their_exact_text() {
            let value = parse(br#"{"big":18446744073709551615}"#).unwrap();
            assert_eq!(value.get("big").unwrap().as_u64(), Some(u64::MAX));
            let over = parse(br#"{"n":99999999999999999999999}"#).unwrap();
            assert_eq!(over.get("n").unwrap().as_u64(), None);
            let frac = parse(br#"{"n":10.5}"#).unwrap();
            assert_eq!(frac.get("n").unwrap().as_u64(), None);
            let negative = parse(br#"{"n":-1}"#).unwrap();
            assert_eq!(negative.get("n").unwrap().as_u64(), None);
            let exp = parse(br#"{"n":1e3}"#).unwrap();
            assert_eq!(exp.get("n").unwrap().as_u64(), None);
            assert_eq!(parse(br#"{"n":0}"#).unwrap().get("n").unwrap().as_u64(), Some(0));
        }

        #[test]
        fn nested_structures_work() {
            let value =
                parse(br#"{ "split" : { "recipients" : ["mall1a", "mall1b"], "amount": 900 } }"#)
                    .unwrap();
            let split = value.get("split").unwrap();
            assert_eq!(split.u64_field("amount").unwrap(), 900);
            assert_eq!(
                split.str_list("recipients").unwrap(),
                alloc::vec!["mall1a", "mall1b"]
            );
        }

        #[test]
        fn escapes_are_decoded() {
            // Multi-byte characters arrive raw in the source and \t as an escape,
            // so both halves of the string reader are covered.
            let mut doc = Vec::from(br#"{"note":"a\"b\\c\nd"#);
            doc.extend_from_slice("é é \u{1f600}".as_bytes());
            doc.extend_from_slice(br#"\t"}"#);
            let value = parse(&doc).unwrap();
            assert_eq!(
                value.get("note").unwrap().as_str(),
                Some("a\"b\\c\ndé é \u{1f600}\t")
            );
            let escaped = parse(br#"{"key\u0021":1,"a":2}"#).unwrap();
            assert_eq!(escaped.get("a").unwrap().as_u64(), Some(2));
        }

        #[test]
        fn rejects_malformed_input() {
            let docs: &[&[u8]] = &[
                br#"{"a":}"#,
                br#"{"a":1,}"#,
                br#"{"a" 1}"#,
                br#"{"a":1} trailing"#,
                br#"[1,2"#,
                br#"{"a":"unterminated"#,
                br#"{"a":tru}"#,
                br#"{"a":1e}"#,
                br#"{"a":01}"#,
                br#"{"a":1.}"#,
                br#"{"a":-}"#,
                br#""unterminated"#,
                br#"{"a":"bad \q"}"#,
                br#"{"a":1`}"#,
                br#"{}extra"#,
                b"",
            ];
            for doc in docs {
                assert!(parse(doc).is_err(), "should not parse: {:?}", doc);
            }
        }

        #[test]
        fn rejects_surrogates_that_are_not_pairs() {
            assert!(parse(br#"{"a":"\ud83d"}"#).is_err());
            assert!(parse(br#"{"a":"\ude00"}"#).is_err());
            assert!(parse(br#"{"a":"\ud83d\ud83d"}"#).is_err());
            assert!(parse(br#"{"a":"a"#).is_err());
        }

        #[test]
        fn bounded_recursion_instead_of_a_stack_overflow() {
            let deep = Vec::from_iter(core::iter::repeat(b'[').take(MAX_DEPTH * 4));
            match parse(&deep) {
                Err(Error {
                    message: "nested too deeply",
                    ..
                }) => {}
                other => panic!("expected a depth error, got ok={}", other.is_ok()),
            }
        }

        #[test]
        fn operation_skips_the_keeper_envelope() {
            let bare = parse(br#"{"pay":{"to":"mall1a"}}"#).unwrap();
            let enveloped = parse(br#"{"action":"wasm_execute","pay":{"to":"mall1a"}}"#).unwrap();
            for msg in [bare, enveloped] {
                let (op, body) = msg.operation().unwrap();
                assert_eq!(op, "pay");
                assert_eq!(body.get("to").unwrap().as_str(), Some("mall1a"));
            }
            let only_envelope = parse(br#"{"action":"wasm_execute"}"#).unwrap();
            assert!(only_envelope.operation().is_none());
        }

        #[test]
        fn replies_escape_and_close() {
            let built = Reply::ok()
                .u64("amount", 42)
                .str("to", "mall1\"x")
                .bool("sent", true)
                .null("note")
                .str_array("paid", &["a", "b"])
                .finish();
            let round = parse(built.as_slice()).unwrap();
            assert_eq!(round.get("amount").unwrap().as_u64(), Some(42));
            assert_eq!(round.get("to").unwrap().as_str(), Some("mall1\"x"));
            assert_eq!(round.get("paid").unwrap().as_array().unwrap().len(), 2);
            assert_eq!(round.get("note").unwrap(), &Json::Null);
            assert_eq!(
                String::from_utf8(built).unwrap(),
                r#"{"ok":true,"amount":42,"to":"mall1\"x","sent":true,"note":null,"paid":["a","b"]}"#
            );
        }

        #[test]
        fn nested_and_failure_replies_are_valid_json() {
            assert_eq!(
                text(Reply::ok().object("split", |r| r
                    .str_array("paid", &["a", "b"])
                    .u64("each", 3))),
                r#"{"ok":true,"split":{"paid":["a","b"],"each":3}}"#
            );
            assert_eq!(
                text(Reply::ok().array_of("sent", 2, |i, r| r
                    .u64("n", i as u64)
                    .bool("ok", true))),
                r#"{"ok":true,"sent":[{"n":0,"ok":true},{"n":1,"ok":true}]}"#
            );

            let failure = text(Reply::fail(r#"bad "key""#));
            assert_eq!(failure, r#"{"ok":false,"error":"bad \"key\""}"#);
            let round = parse(failure.as_bytes()).unwrap();
            assert_eq!(round.get("ok").unwrap().as_bool(), Some(false));
            assert_eq!(round.get("error").unwrap().as_str(), Some(r#"bad "key""#));
        }

        #[test]
        fn field_errors_name_the_field() {
            let value = parse(br#"{"amount":"12","list":[1,"b"],"empty":""}"#).unwrap();
            assert_eq!(
                value.u64_field("amount").unwrap_err().0,
                r#""amount" must be a whole number"#
            );
            assert_eq!(
                value.str_field("empty").unwrap_err().0,
                r#""empty" must be a non-empty string"#
            );
            assert_eq!(
                value.str_list("list").unwrap_err().0,
                r#""list" must hold strings"#
            );
            assert!(value.str_field("nope").is_err());
            assert!(value.u64_field("nope").is_err());
        }
    }
}

// ---------------------------------------------------------------------------
// Tests that need no chain
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::format;

    /// Stage a message the way `writeRawBytes` does: `allocate` exactly its
    /// length, then write it there. A pointer into the test binary's own memory
    /// would be outside the module's heap, and `copy_out` rightly refuses it.
    fn pass(msg: &[u8]) -> (u32, u32) {
        let ptr = allocate(msg.len() as u32);
        write_at(ptr, msg);
        (ptr, msg.len() as u32)
    }

    /// Decode a region pointer the way `readRegion` does.
    fn take_region(head: u32) -> String {
        let first = copy_out(head, 4).unwrap();
        let len = u32::from_le_bytes([first[0], first[1], first[2], first[3]]);
        String::from_utf8(copy_out(head + 4, len).unwrap().to_vec()).unwrap()
    }

    #[test]
    fn the_heap_is_bounded_and_monotonic() {
        let first = allocate(16);
        let second = allocate(16);
        assert!(first < second);
        assert!(u64::from(second) + 16 <= u64::from(heap_end()));
    }

    #[test]
    fn a_message_outside_the_heap_is_refused_not_followed() {
        assert!(copy_out(heap_end(), 1).is_none());
        assert!(copy_out(heap_base(), HEAP_BYTES + 1).is_none());
        assert!(copy_out(u32::MAX, u32::MAX).is_none());
        assert!(copy_out(heap_base(), 8).is_some());
    }

    #[test]
    fn regions_round_trip_through_the_heap() {
        let payload = Vec::from(&b"{\"ok\":true}"[..]);
        let head = host::region(&payload);
        assert_eq!(take_region(head), r#"{"ok":true}"#);
    }

    #[test]
    fn a_counter_uses_the_same_le_encoding_as_a_region() {
        let value: u64 = 9_000_000_000;
        assert_eq!(u64::from_le_bytes(value.to_le_bytes()), value);
        // Off-chain nothing is stored, so this checks the codec path returns the
        // documented "unset" reading rather than a stale value.
        assert!(!host::set_u64("total_in", value));
        assert_eq!(host::get_u64("total_in"), 0);
    }

    #[test]
    fn off_chain_host_calls_report_nothing_rather_than_panicking() {
        assert_eq!(host::get("anything"), None);
        assert!(!host::set("anything", b"value"));
        assert_eq!(host::balance("mall1abc"), 0);
        assert!(!host::send("mall1abc", 1));
        assert!(!host::allow("mall1abc", 1));
        assert!(!host::pull("mall1abc", "mall1def", 1));
        assert_eq!(host::allowance("mall1abc"), 0);
        assert_eq!(host::sender(), "");
        assert_eq!(host::contract_address(), "");
        host::write("anything", b"value");
    }

    #[test]
    fn invoke_returns_a_handler_failure_as_a_reply_not_a_trap() {
        let (ptr, len) = pass(br#"{"pay":{"to":"mall1a","amount":5}}"#);
        let head = invoke(ptr, len, |msg| {
            let (op, _) = msg.operation().ok_or(Failure::new("no operation"))?;
            Err::<Vec<u8>, Failure>(Failure::new(format!("unsupported: {}", op)))
        });
        assert_eq!(take_region(head), r#"{"ok":false,"error":"unsupported: pay"}"#);
    }

    #[test]
    fn invoke_returns_a_handler_success_as_a_region() {
        let (ptr, len) = pass(br#"{"action":"wasm_execute","whoami":{}}"#);
        let head = invoke(ptr, len, |msg| {
            let (op, _) = msg.operation().ok_or(Failure::new("no operation"))?;
            Ok(json::Reply::ok().str("op", op).finish())
        });
        assert_eq!(take_region(head), r#"{"ok":true,"op":"whoami"}"#);
    }

    #[test]
    fn invoke_refuses_a_message_that_is_not_json() {
        let (ptr, len) = pass(b"not json at all");
        let head = invoke(ptr, len, |_| Ok(Vec::new()));
        let reply = take_region(head);
        assert!(reply.starts_with(r#"{"ok":false,"error":""#), "got {}", reply);
        assert!(reply.contains("byte"), "got {}", reply);
        // The malformed input never reached the handler.
        assert!(!reply.contains("op"));
    }

    #[test]
    fn invoke_survives_a_pointer_the_module_does_not_own() {
        // A host that passed a pointer outside the heap must not make the
        // contract read arbitrary memory: it reads nothing, and reports it.
        let head = invoke(0xffff_fff0, 40, |_| Ok(Vec::new()));
        assert!(take_region(head).contains("unexpected end of input"));
    }
}
