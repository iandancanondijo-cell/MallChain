package types

import "fmt"

// Mallcoin's market quote is stored in integer KES cents. These initial prices
// are protocol floors, not merely display defaults: every chain write and every
// backend/frontend quote must stay inside the same band.
const (
	InitialBuyPriceCents  uint64 = 62 // KES 0.62
	InitialSellPriceCents uint64 = 58 // KES 0.58

	// The existing 1.5x upper band remains unchanged.
	MaxBuyPriceCents  uint64 = InitialBuyPriceCents * 3 / 2  // KES 0.93
	MaxSellPriceCents uint64 = InitialSellPriceCents * 3 / 2 // KES 0.87
)

// InitialMarketPrice is the canonical constructor for an unset quote.
func InitialMarketPrice() MarketPrice {
	return MarketPrice{BuyPrice: InitialBuyPriceCents, SellPrice: InitialSellPriceCents}
}

// NormalizeMarketPrice clamps a quote to the protocol band while preserving
// volume and height metadata. It is used at every write boundary and by the
// upgrade correction so legacy state cannot keep quoting below the floor or
// above the ceiling.
func NormalizeMarketPrice(market MarketPrice) MarketPrice {
	market.BuyPrice = clampMarketPrice(market.BuyPrice, InitialBuyPriceCents, MaxBuyPriceCents)
	market.SellPrice = clampMarketPrice(market.SellPrice, InitialSellPriceCents, MaxSellPriceCents)
	return market
}

// MarketPriceInBand reports whether both sides already satisfy the invariant.
func MarketPriceInBand(market MarketPrice) bool {
	return market.BuyPrice >= InitialBuyPriceCents && market.BuyPrice <= MaxBuyPriceCents &&
		market.SellPrice >= InitialSellPriceCents && market.SellPrice <= MaxSellPriceCents
}

// Validate rejects an out-of-band genesis quote. InitGenesis also normalizes as
// a defensive backstop, but validation makes a bad genesis fail before any state
// is written.
func (market MarketPrice) Validate() error {
	if !MarketPriceInBand(market) {
		return fmt.Errorf("market price outside protocol band: buy %d cents (want %d..%d), sell %d cents (want %d..%d)",
			market.BuyPrice, InitialBuyPriceCents, MaxBuyPriceCents,
			market.SellPrice, InitialSellPriceCents, MaxSellPriceCents)
	}
	return nil
}

func clampMarketPrice(price, floor, ceiling uint64) uint64 {
	if price < floor {
		return floor
	}
	if price > ceiling {
		return ceiling
	}
	return price
}
