package types

import (
	"fmt"
	"strconv"
	"strings"
)

// BridgeMemoPrefix identifies outbound bridge transfers in IBC packet memos.
const BridgeMemoPrefix = "crosschain:"

// FormatBridgeMemo encodes a transfer id into an IBC memo.
func FormatBridgeMemo(transferID uint64) string {
	return BridgeMemoPrefix + strconv.FormatUint(transferID, 10)
}

// ParseBridgeMemo extracts a transfer id from an IBC memo. Parsing is strict:
// the entire suffix must be a canonical, positive uint64 with no signs,
// whitespace, leading zeroes, or trailing data.
func ParseBridgeMemo(memo string) (uint64, bool) {
	if !strings.HasPrefix(memo, BridgeMemoPrefix) {
		return 0, false
	}

	suffix := strings.TrimPrefix(memo, BridgeMemoPrefix)
	if suffix == "" || suffix[0] < '1' || suffix[0] > '9' {
		return 0, false
	}
	for _, r := range suffix {
		if r < '0' || r > '9' {
			return 0, false
		}
	}

	id, err := strconv.ParseUint(suffix, 10, 64)
	if err != nil || id == 0 {
		return 0, false
	}
	if fmt.Sprint(id) != suffix {
		return 0, false
	}
	return id, true
}
