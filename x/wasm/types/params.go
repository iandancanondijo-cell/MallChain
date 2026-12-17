package types

import (
	"bytes"
	"encoding/binary"
	"fmt"
)

const (
	DefaultMaxCodeSizeBytes  = uint64(256 * 1024)
	DefaultExecutionTimeoutMs = uint64(500)

	// Governance-tunable bounds. The upper ceilings exist so a single passed
	// proposal cannot turn the VM into an unbounded CPU/memory sink; the lower
	// floors keep a contract from being impossible to run.
	MinCodeSizeBytes   = uint64(1024)
	MaxCodeSizeBytesCap = uint64(4 * 1024 * 1024)
	MinExecutionTimeoutMs = uint64(10)
	MaxExecutionTimeoutMs = uint64(10_000)
)

// Params are the wasm module parameters persisted on-chain and updated only
// through a governance proposal (MsgUpdateParams).
type Params struct {
	MaxCodeSizeBytes   uint64    `json:"max_code_size_bytes"`
	ExecutionTimeoutMs uint64    `json:"execution_timeout_ms"`
	GasConfig          GasConfig `json:"gas_config"`
}

func DefaultParams() Params {
	return Params{
		MaxCodeSizeBytes:   DefaultMaxCodeSizeBytes,
		ExecutionTimeoutMs: DefaultExecutionTimeoutMs,
		GasConfig:          DefaultGasConfig(),
	}
}

func (p Params) Validate() error {
	if p.MaxCodeSizeBytes < MinCodeSizeBytes || p.MaxCodeSizeBytes > MaxCodeSizeBytesCap {
		return fmt.Errorf("max_code_size_bytes must be between %d and %d, got %d",
			MinCodeSizeBytes, MaxCodeSizeBytesCap, p.MaxCodeSizeBytes)
	}
	if p.ExecutionTimeoutMs < MinExecutionTimeoutMs || p.ExecutionTimeoutMs > MaxExecutionTimeoutMs {
		return fmt.Errorf("execution_timeout_ms must be between %d and %d, got %d",
			MinExecutionTimeoutMs, MaxExecutionTimeoutMs, p.ExecutionTimeoutMs)
	}
	if p.GasConfig.DefaultGasLimit == 0 {
		return fmt.Errorf("gas_config.default_gas_limit must be positive")
	}
	if p.GasConfig.PerCallGasCost == 0 {
		return fmt.Errorf("gas_config.per_call_gas_cost must be positive")
	}
	return nil
}

// ValidateWasmBinary performs structural WebAssembly validation (magic,
// version, well-formed section framing, section order) plus the size ceiling.
// StoreCode used to check only the byte count, so arbitrary non-wasm blobs
// were accepted and failed later at instantiate time.
func ValidateWasmBinary(wasmBytes []byte, maxSize uint64) error {
	if len(wasmBytes) == 0 {
		return fmt.Errorf("contract code is empty")
	}
	if maxSize == 0 {
		maxSize = DefaultMaxCodeSizeBytes
	}
	if uint64(len(wasmBytes)) > maxSize {
		return fmt.Errorf("contract code exceeds maximum size (%d > %d bytes)", len(wasmBytes), maxSize)
	}
	if len(wasmBytes) < 8 {
		return fmt.Errorf("contract code is truncated: missing wasm header")
	}
	if !bytes.Equal(wasmBytes[:4], []byte{0x00, 0x61, 0x73, 0x6d}) {
		return fmt.Errorf("contract code is not a WebAssembly module (bad magic)")
	}
	if version := binary.LittleEndian.Uint32(wasmBytes[4:8]); version != 1 {
		return fmt.Errorf("unsupported wasm binary version %d", version)
	}

	i := 8
	var lastNonCustom byte
	for i < len(wasmBytes) {
		sectionID := wasmBytes[i]
		i++
		if sectionID > 12 {
			return fmt.Errorf("invalid wasm section id %d", sectionID)
		}

		var size uint64
		var shift uint
		for {
			if i >= len(wasmBytes) {
				return fmt.Errorf("truncated wasm section size")
			}
			b := wasmBytes[i]
			i++
			size |= uint64(b&0x7f) << shift
			if b&0x80 == 0 {
				break
			}
			shift += 7
			if shift > 35 {
				return fmt.Errorf("invalid wasm section size (LEB128 too long)")
			}
		}
		if size > uint64(len(wasmBytes)-i) {
			return fmt.Errorf("wasm section size %d exceeds remaining module bytes %d", size, len(wasmBytes)-i)
		}
		// Custom sections (0) may appear anywhere; standard sections must be
		// strictly increasing and appear at most once.
		if sectionID != 0 {
			if sectionID <= lastNonCustom {
				return fmt.Errorf("wasm section %d is out of order or duplicated", sectionID)
			}
			lastNonCustom = sectionID
		}
		i += int(size)
	}
	return nil
}
