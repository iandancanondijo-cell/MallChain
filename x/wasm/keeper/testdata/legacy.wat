;; The legacy short host names — db_read, db_write, get_balance, transfer —
;; which the first contracts (testdata/echo.wat) and any module already built
;; against them still import.
;;
;; This fixture exists to prove the descriptive renames did not break the old
;; names: they link, they still reach x/wasmbridge, and they still behave.
;;
;; Rebuild after editing:  wabt wat2wasm legacy.wat -o legacy.wasm
(module
  (import "env" "db_write" (func $db_write (param i32 i32 i32 i32)))
  (import "env" "db_read" (func $db_read (param i32 i32) (result i32)))
  (import "env" "get_balance" (func $get_balance (param i32 i32) (result i64)))
  (import "env" "transfer" (func $transfer (param i32 i32 i64) (result i32)))

  (memory (export "memory") 1)

  (global $bp (mut i32) (i32.const 8192))
  (func (export "allocate") (param $size i32) (result i32)
    (local $ptr i32)
    (local.set $ptr (global.get $bp))
    (global.set $bp (i32.add (global.get $bp) (local.get $size)))
    (local.get $ptr)
  )

  (data (i32.const 1024) "mall1kygh2sp4yp0chd42sg3rpm5qwer02cu0ulgxaw") ;; PEER (43 bytes)
  (data (i32.const 900) "bal")
  (data (i32.const 904) "xfr")

  ;; 256: balance as 8 little-endian bytes. 264: transfer status, one byte.
  (func (export "_instantiate") (param $msg_ptr i32) (param $msg_len i32) (result i32)
    (i32.const 0)
  )

  ;; Reads the balance through the legacy name, persists it with the legacy
  ;; writer, pays 99 through the legacy transfer, records that status, then
  ;; returns db_read("bal") — so a passing execution means the whole legacy
  ;; chain (host call, keeper-backed write, host read, memory bridge) works.
  (func (export "_execute") (param $msg_ptr i32) (param $msg_len i32) (result i32)
    (i64.store (i32.const 256) (call $get_balance (i32.const 1024) (i32.const 43)))
    (call $db_write (i32.const 900) (i32.const 3) (i32.const 256) (i32.const 8))
    (i32.store8 (i32.const 264) (call $transfer (i32.const 1024) (i32.const 43) (i64.const 99)))
    (call $db_write (i32.const 904) (i32.const 3) (i32.const 264) (i32.const 1))
    (call $db_read (i32.const 900) (i32.const 3))
  )

  (func (export "_query") (param $msg_ptr i32) (param $msg_len i32) (result i32)
    (call $db_read (i32.const 900) (i32.const 3))
  )
)
