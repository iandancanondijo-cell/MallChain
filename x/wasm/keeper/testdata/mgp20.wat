;; A contract that exercises the documented MGP-20 host surface by name —
;; mgp20_balance, mgp20_transfer, mgp20_approve, mgp20_transfer_from,
;; mgp20_allowance — plus the descriptive storage names (storage_get /
;; storage_set) and the two identity imports (get_sender /
;; get_contract_address).
;;
;; Before these names were registered, a module written against the published
;; ABI could not even instantiate: the runtime only exported the short legacy
;; names, and the documented ones existed in no host module at all. This
;; fixture is the regression test for exactly that — it imports nothing but
;; documented names, so it fails to link if any of them disappears.
;;
;; Rebuild after editing:  wabt wat2wasm mgp20.wat -o mgp20.wasm
(module
  (import "env" "mgp20_balance" (func $balance (param i32 i32) (result i64)))
  (import "env" "mgp20_transfer" (func $transfer (param i32 i32 i64) (result i32)))
  (import "env" "mgp20_approve" (func $approve (param i32 i32 i64) (result i32)))
  (import "env" "mgp20_transfer_from" (func $pull (param i32 i32 i32 i32 i64) (result i32)))
  (import "env" "mgp20_allowance" (func $allowance (param i32 i32) (result i64)))
  (import "env" "storage_set" (func $set (param i32 i32 i32 i32) (result i32)))
  (import "env" "storage_get" (func $get (param i32 i32) (result i32)))
  (import "env" "get_sender" (func $sender (result i32)))
  (import "env" "get_contract_address" (func $self (result i32)))

  (memory (export "memory") 1)

  ;; Bump allocator, starting clear of every fixed offset below. The host calls
  ;; this for each region it hands back, so it must be a real export.
  (global $bp (mut i32) (i32.const 8192))
  (func (export "allocate") (param $size i32) (result i32)
    (local $ptr i32)
    (local.set $ptr (global.get $bp))
    (global.set $bp (i32.add (global.get $bp) (local.get $size)))
    (local.get $ptr)
  )

  ;; Operand addresses: two valid bech32 peers, and the state keys the results
  ;; get persisted under so the test can read them back from the keeper rather
  ;; than trusting a value this module made up.
  (data (i32.const 1024) "mall1kygh2sp4yp0chd42sg3rpm5qwer02cu0ulgxaw") ;; PEER   (43 bytes)
  (data (i32.const 1080) "mall13gfn23xkd9jslxdzssz8z8sdeatcg0gzrks8sh") ;; PAYOUT (43 bytes)
  (data (i32.const 900) "balance")
  (data (i32.const 908) "transfer")
  (data (i32.const 916) "approve")
  (data (i32.const 924) "pull")
  (data (i32.const 930) "allowance")
  (data (i32.const 944) "setter")

  ;; Scratch slots: 256 balance (i64), 264 allowance (i64),
  ;; 272/273/274 transfer/approve/pull statuses (i32 each, stored as one byte),
  ;; 280 storage_set's own status, 300..303 the query attempt statuses.
  (func (export "_instantiate") (param $msg_ptr i32) (param $msg_len i32) (result i32)
    (i32.const 0)
  )

  ;; Every token call is made with fixed, checkable arguments, each result is
  ;; written into contract state through storage_set, and the execution returns
  ;; the sender region — so the test sees the host's own memory bridge, the
  ;; documented names, and the x/wasmbridge call arguments at once.
  (func (export "_execute") (param $msg_ptr i32) (param $msg_len i32) (result i32)
    (i64.store (i32.const 256) (call $balance (i32.const 1024) (i32.const 43)))
    (i32.store8 (i32.const 280) (call $set (i32.const 900) (i32.const 7) (i32.const 256) (i32.const 8)))
    (i32.store8 (i32.const 272) (call $transfer (i32.const 1024) (i32.const 43) (i64.const 12345)))
    (i32.store8 (i32.const 281) (call $set (i32.const 908) (i32.const 8) (i32.const 272) (i32.const 1)))
    (i32.store8 (i32.const 273) (call $approve (i32.const 1024) (i32.const 43) (i64.const 777)))
    (i32.store8 (i32.const 282) (call $set (i32.const 916) (i32.const 7) (i32.const 273) (i32.const 1)))
    (i32.store8 (i32.const 274) (call $pull (i32.const 1024) (i32.const 43) (i32.const 1080) (i32.const 43) (i64.const 55)))
    (i32.store8 (i32.const 283) (call $set (i32.const 924) (i32.const 4) (i32.const 274) (i32.const 1)))
    (i64.store (i32.const 264) (call $allowance (i32.const 1024) (i32.const 43)))
    (i32.store8 (i32.const 284) (call $set (i32.const 930) (i32.const 9) (i32.const 264) (i32.const 8)))
    ;; storage_set's own status codes are persisted too (key "setter"), so a
    ;; silent write failure cannot make the results above look like a pass.
    (i32.store8 (i32.const 285) (call $set (i32.const 944) (i32.const 6) (i32.const 280) (i32.const 6)))
    (call $sender)
  )

  ;; Queries run with a read-only host environment. This tries every mutating
  ;; import and confirms the read-only ones still answer; it returns the
  ;; contract's own address, which only a working read path can produce.
  (func (export "_query") (param $msg_ptr i32) (param $msg_len i32) (result i32)
    (i32.store8 (i32.const 300) (call $transfer (i32.const 1024) (i32.const 43) (i64.const 1)))
    (i32.store8 (i32.const 301) (call $approve (i32.const 1024) (i32.const 43) (i64.const 1)))
    (i32.store8 (i32.const 302) (call $pull (i32.const 1024) (i32.const 43) (i32.const 1080) (i32.const 43) (i64.const 1)))
    (i32.store8 (i32.const 303) (call $set (i32.const 900) (i32.const 7) (i32.const 256) (i32.const 8)))
    (drop (call $balance (i32.const 1024) (i32.const 43)))
    (drop (call $allowance (i32.const 1024) (i32.const 43)))
    (drop (call $get (i32.const 900) (i32.const 7)))
    (call $self)
  )
)
