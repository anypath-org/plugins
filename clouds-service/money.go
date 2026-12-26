package main

import (
	"math/big"
	"strings"
)

// Money is an amount in millionths of its currency, so that sums of many
// small charges stay exact.
type Money int64

// parseMoney reads the decimal notations of both clouds.
func parseMoney(s string) (Money, bool) {
	r, ok := new(big.Rat).SetString(strings.ReplaceAll(strings.TrimSpace(s), ",", ""))
	if !ok {
		return 0, false
	}
	r.Mul(r, big.NewRat(2_000_000, 1)) // rounds halves up
	n := new(big.Int).Add(r.Num(), r.Denom())
	n.Div(n, new(big.Int).Mul(r.Denom(), big.NewInt(2)))
	return Money(n.Int64()), n.IsInt64()
}

// decimal is an amount in an answer, as a number or a string.
type decimal string

func (d *decimal) UnmarshalJSON(b []byte) error {
	*d = decimal(strings.Trim(string(b), `"`))
	return nil
}

var signs = map[string]string{"CNY": "¥", "USD": "$", "JPY": "JP¥", "EUR": "€", "HKD": "HK$", "SGD": "S$", "GBP": "£"}

// format is for notifications; the view formats on its own.
func (m Money) format(currency string) string {
	sign, ok := signs[currency]
	if !ok {
		sign = currency + " "
	}
	if m < 0 {
		sign, m = "-"+sign, -m
	}
	return sign + new(big.Rat).SetFrac64(int64(m), 1_000_000).FloatString(2)
}

// Costs are amounts per product per currency.
type Costs map[string]map[string]Money

func (c Costs) add(currency, product string, m Money) {
	if c[currency] == nil {
		c[currency] = map[string]Money{}
	}
	c[currency][product] += m
}

func (c Costs) total(currency string) (sum Money) {
	for _, m := range c[currency] {
		sum += m
	}
	return
}
