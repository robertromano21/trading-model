const types = Object.freeze({ stocks: 1, bonds: 2, crypto: 4, commodities: 8, currencies: 16, options: 32,
  other: 64, cash: 128 });

const bondFunds = new Set("AGG BIL BND BNDX BSV EMB GOVT HYG IEF IEI JNK LQD MBB MUB SCHP SGOV SHV SHY TBF TBT TIP TLH TLT TLTW TMF TMV VGIT VGSH VGLT VTEB VCIT VCSH".split(" "));
const commodityFunds = new Set("BOIL COMT CPER DBA DBC DBB DBE DJP GSG GLD GLDM IAU IAUM KOLD PALL PDBC PPLT SLV SIVR UCO UGL UNG USL USO GLL SCO".split(" "));
const currencyFunds = new Set("CEW EUO FXY FXA FXB FXC FXE FXF UDN ULE UUP YCL YCS".split(" "));
const cryptoFunds = new Set("ARKB BITB BITO BITI BTC BTCW BTCO BITX BTCL ETH ETHE ETHA ETHV FBTC FETH GBTC HODL IBIT SBIT EZBC".split(" "));
const coins = new Set("BTC ETH SOL AVAX LINK ADA BCH DOGE DOT HBAR LTC MATIC POL SUI UNI XLM XRP ZEC".split(" "));
const volatilityFunds = new Set(["SVIX", "SVXY", "UVIX", "UVXY", "VIXY", "VXX"]);
const explicitClass = Object.freeze({
  STOCK: types.stocks, EQUITY: types.stocks, BOND: types.bonds, FIXEDINCOME: types.bonds,
  CRYPTO: types.crypto, CRYPTOCURRENCY: types.crypto, DIGITALASSET: types.crypto,
  COMMODITY: types.commodities, FOREX: types.currencies, CURRENCY: types.currencies,
  OPTION: types.options, OPTIONS: types.options, CASH: types.cash,
});

export function holdingsFilter(query) {
  const selected = String(query ?? "").split(",");
  const mask = selected.reduce((result, type) => result | (Object.hasOwn(types, type) ? types[type] : 0), 0);
  return mask || null;
}

function positionType(position, family) {
  const ticker = String(position.ticker ?? position.symbol ?? "").trim().toUpperCase();
  const asset = String(position.assetType ?? position.asset_type ?? position.assetClass ?? position.asset_class ?? "")
    .toUpperCase().replace(/[^A-Z]/g, "");
  if (explicitClass[asset] === types.options || /^[A-Z0-9.]{1,6}\s*\d{6}[CP]\d{8}$/.test(ticker)) return types.options;
  if (bondFunds.has(ticker)) return types.bonds;
  if (commodityFunds.has(ticker)) return types.commodities;
  if (currencyFunds.has(ticker)) return types.currencies;
  if (cryptoFunds.has(ticker) || coins.has(ticker.split(/[-/]/)[0]) && /[-/]/.test(ticker) ||
      coins.has(ticker) && ["crypto", "intraday"].includes(family)) return types.crypto;
  if (volatilityFunds.has(ticker)) return types.other;
  if (Object.hasOwn(explicitClass, asset)) return explicitClass[asset];
  if (asset && !["ETF", "ETP", "MUTUALFUND"].includes(asset)) return types.other;
  return /^[A-Z][A-Z0-9.-]{0,11}$/.test(ticker) ? types.stocks : types.other;
}

export function paperHoldingsMask(positions, family) {
  const entries = Array.isArray(positions) ? positions : positions && typeof positions === "object"
    ? Object.entries(positions).map(([ticker, position]) => typeof position === "number" ? { ticker, quantity: position } : { ticker, ...position })
    : null;
  if (!entries) return null;
  let mask = 0;
  for (const position of entries) {
    if (!position) continue;
    const quantity = position.shares ?? position.quantity ?? position.qty ?? position.contracts;
    if (quantity != null && Number(quantity) === 0) continue;
    mask |= positionType(position, family) & ~types.cash;
  }
  return mask || types.cash;
}

export function paperHoldingTypes(mask) {
  return mask == null ? null : Object.keys(types).filter((type) => (mask & types[type]) !== 0);
}
