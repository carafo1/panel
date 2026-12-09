/**
 * ISO 4217 currency codes the panel accepts for plans, invoices and wallets.
 *
 * Plans used to take any string as a currency, so a typo ("UDS") created a
 * plan whose invoices no gateway could charge and whose revenue no report
 * could add up. This is the list of active ISO 4217 alphabetic codes (funds
 * and precious-metal codes such as XAU/XDR left out: nobody pays hosting in
 * them).
 */
export const ISO_4217_CODES: ReadonlySet<string> = new Set(
  (
    'AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL ' +
    'BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ' +
    'ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR ' +
    'IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL ' +
    'LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR ' +
    'NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD ' +
    'SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX ' +
    'USD UYU UZS VES VND VUV WST XAF XCD XCG XOF XPF YER ZAR ZMW ZWG'
  ).split(' ')
)

/** Upper-cased ISO code when valid, otherwise null. */
export function parseCurrency(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim().toUpperCase()
  return ISO_4217_CODES.has(v) ? v : null
}

/** "USD 12.50" — never a hard-coded "$" for a figure that may be another currency. */
export function formatMoney(amount: number, currency: string): string {
  const c = (currency || 'USD').toUpperCase()
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency: c }).format(amount)
  } catch {
    return `${c} ${amount.toFixed(2)}`
  }
}
