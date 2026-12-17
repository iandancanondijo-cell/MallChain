;; A contract that tries to take more memory than the chain allows.
;;
;; Two things make this the fixture for the memory cap, and neither of them is
;; something a gas test can catch: memory.grow is an *instruction*, so the
;; per-function-call meter never sees it, and a module can also declare its
;; minimum size above the limit at validation time. Both have to be refused by
;; the runtime rather than by convention.
;;
;; Rebuild with:
;;   /tmp/watbuild/node_modules/.bin/wat2wasm hog.wat -o hog.wasm
(module
  (memory (export "memory") 1)

  (func (export "allocate") (param $size i32) (result i32) (i32.const 1024))
  (func (export "_instantiate") (param $msg_ptr i32) (param $msg_len i32) (result i32) (i32.const 0))

  ;; 4096 pages is 256 MiB — over MaxWasmMemoryPages, so the grow must fail and
  ;; leave the module on its single page. The store then lands outside linear
  ;; memory and traps, which is the observable proof: a runtime that allowed the
  ;; growth would write the byte and return 0 ("no result"), and the call would
  ;; succeed.
  (func (export "_execute") (param $msg_ptr i32) (param $msg_len i32) (result i32)
    (drop (memory.grow (i32.const 4096)))
    (i32.store8 (i32.const 40000000) (i32.const 7))
    (i32.const 0)
  )
)
