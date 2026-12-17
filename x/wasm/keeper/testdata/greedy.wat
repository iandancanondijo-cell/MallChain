;; The other way to ask for too much memory: declare it up front.
;;
;; A module whose minimum is above MaxWasmMemoryPages must not instantiate at
;; all. This is the deploy-time half of the cap; testdata/hog.wat is the
;; run-time half.
;;
;; Rebuild with:
;;   /tmp/watbuild/node_modules/.bin/wat2wasm greedy.wat -o greedy.wasm
(module
  (memory (export "memory") 600) ;; 600 pages = 37.5 MiB, over the 512-page cap

  (func (export "allocate") (param $size i32) (result i32) (i32.const 1024))
  (func (export "_instantiate") (param $msg_ptr i32) (param $msg_len i32) (result i32) (i32.const 0))
  (func (export "_execute") (param $msg_ptr i32) (param $msg_len i32) (result i32) (i32.const 0))
)
