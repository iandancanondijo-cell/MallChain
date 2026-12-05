package types

import (
	"fmt"
	"strings"
)

// crockfordAlphabet is Crockford's base32: it omits I, L, O and U so a code
// read aloud or copied by hand cannot be ambiguous. Listing codes are decimal
// sequences, but the check characters use this alphabet.
const crockfordAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// codeCheck derives two check characters from the alphanumeric part of a code.
//
// Each symbol is weighted by its position, so a single mistyped character and
// an adjacent transposition ("…42-XK" written as "…24-XK") both produce a
// different pair. That is what makes a chain-issued code safe to quote in a
// support ticket or type into a search box: a wrong copy fails loudly instead
// of resolving to somebody else's product.
func codeCheck(payload string) string {
	var weighted, shifted int
	pos := 0
	for _, r := range strings.ToUpper(payload) {
		v := strings.IndexRune(crockfordAlphabet, r)
		if v < 0 {
			continue
		}
		pos++
		weighted += v * pos
		shifted += v * (pos + 1)
	}
	n := len(crockfordAlphabet)
	return string([]byte{crockfordAlphabet[weighted%n], crockfordAlphabet[shifted%n]})
}

// CategoryCode compresses a category name into the three letters carried inside
// a sku, so the code says what kind of thing was bought ("FOO", "CLE"). It is
// deliberately lossy and stable: the sequence number, not these letters, is
// what guarantees uniqueness.
func CategoryCode(category string) string {
	var b strings.Builder
	for _, r := range strings.ToUpper(strings.TrimSpace(category)) {
		if (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
		if b.Len() == 3 {
			break
		}
	}
	out := b.String()
	if out == "" {
		return "GEN"
	}
	for len(out) < 3 {
		out += "X"
	}
	return out
}

// KindLetter is the product/service marker carried in a sku.
func KindLetter(kind ListingKind) string {
	switch kind {
	case ListingKind_LISTING_KIND_PRODUCT:
		return "P"
	case ListingKind_LISTING_KIND_SERVICE:
		return "S"
	default:
		return ""
	}
}

// ListingID mints the primary code for a sequence value.
func ListingID(seq uint64) string {
	base := fmt.Sprintf("%s%s%06d", ListingIDPrefix, CodeSeparator, seq)
	return base + CodeSeparator + codeCheck(base)
}

// ListingSKU mints the buyer/seller-facing code for a sequence value. It
// carries the same sequence as the listing id — the two always agree — plus the
// kind and category, so a code alone tells you whether it is goods or a job and
// what sort. An unknown kind returns an error rather than inventing a code.
func ListingSKU(kind ListingKind, category string, seq uint64) (string, error) {
	letter := KindLetter(kind)
	if letter == "" {
		return "", fmt.Errorf("cannot mint a sku for listing kind %d", int32(kind))
	}
	base := fmt.Sprintf("%s%s%s%s%s%s%06d",
		SKUPrefix, letter, CodeSeparator,
		CategoryCode(category), CodeSeparator,
		"", seq,
	)
	return base + CodeSeparator + codeCheck(base), nil
}

// LooksLikeListingCode reports whether a string is a code this module could
// actually have minted — right prefix, numeric sequence, and check characters
// that recompute to the same pair. It is shape validation only; existence is the
// keeper's job. Catching a mistyped code here means the tx is rejected with a
// clear message instead of failing later as "listing not found".
func LooksLikeListingCode(code string) bool {
	upper := strings.ToUpper(strings.TrimSpace(code))
	parts := strings.Split(upper, CodeSeparator)

	switch {
	case len(parts) == 3 && parts[0] == ListingIDPrefix:
		seq, ok := parseSeq(parts[1])
		if !ok {
			return false
		}
		return ListingID(seq) == upper

	case len(parts) == 4 && strings.HasPrefix(parts[0], SKUPrefix) && len(parts[0]) == len(SKUPrefix)+1:
		letter := parts[0][len(SKUPrefix):]
		var kind ListingKind
		switch letter {
		case "P":
			kind = ListingKind_LISTING_KIND_PRODUCT
		case "S":
			kind = ListingKind_LISTING_KIND_SERVICE
		default:
			return false
		}
		seq, ok := parseSeq(parts[2])
		if !ok {
			return false
		}
		minted, err := ListingSKU(kind, parts[1], seq)
		return err == nil && minted == upper
	}

	return false
}

func parseSeq(segment string) (uint64, bool) {
	if segment == "" {
		return 0, false
	}
	var seq uint64
	for _, r := range segment {
		if r < '0' || r > '9' {
			return 0, false
		}
		seq = seq*10 + uint64(r-'0')
	}
	if seq == 0 {
		return 0, false
	}
	return seq, true
}

// SplitListingSeq reads the sequence back out of a listing id or sku. It is the
// inverse used by tests and by anything that has to prove two codes describe the
// same listing.
func SplitListingSeq(code string) (uint64, bool) {
	parts := strings.Split(strings.ToUpper(strings.TrimSpace(code)), CodeSeparator)
	if len(parts) < 2 {
		return 0, false
	}
	// Drop the trailing check characters, then read the numeric segment.
	if len(parts) >= 3 {
		parts = parts[:len(parts)-1]
	}
	return parseSeq(parts[len(parts)-1])
}
