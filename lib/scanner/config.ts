export const SCAN_RULES = {
  minDiscountPct: 65,
  maxEligiblePrice: 10000,
  /** Normal (market) price must be at least this, so cheap junk at 75% off isn't flagged. */
  minOriginalPrice: 50,
  maxQuantity: 3,
  /** Same product (ASIN/EAN/model) is not re-alerted within this window. */
  realertAfterDays: 14,
  maxAlertsPerScan: 20,
} as const

export const SCAN_LIMITS = {
  /** Leave time to persist results and send alerts inside Hobby's 60s function cap. */
  timeBudgetMs: 90_000,
  fetchTimeoutMs: 6_000,
  detailConcurrency: 2,
  maxDetailFetchesPerSource: 15,
  staleScanAfterMs: 10 * 60_000,
} as const

export const USER_AGENT = 'Mozilla/5.0 (compatible; DealHunterAlerts/1.0; notifications only, no purchasing)'

export const CATEGORY_RULES: { name: string; pattern: RegExp }[] = [
  {
    name: 'PC hardware',
    pattern:
      /\b(pc|computer|hardware|grafikkarte|gpu|geforce|rtx|radeon|prozessor|cpu|ryzen|intel core|mainboard|ssd|nvme|festplatte|hdd|arbeitsspeicher|ddr[45]|ram|netzteil|monitor|laptop|notebook|tastatur|maus|router|nas)\b/i,
  },
  {
    name: 'Cameras',
    pattern:
      /\b(foto|kamera|camera|objektiv|systemkamera|spiegelreflex|action-?cam|gopro|dji|insta360|canon eos|nikon|fujifilm|sony alpha|lumix)\b/i,
  },
  {
    name: 'Power tools',
    pattern:
      /\b(werkzeug|heimwerk\w*|baumarkt|akkuschrauber|bohrmaschine|bohrhammer|schlagschrauber|winkelschleifer|kreissäge|stichsäge|makita|dewalt|milwaukee|einhell|metabo|ryobi|bosch professional|hikoki)\b/i,
  },
  {
    name: 'Household appliances',
    pattern:
      /\b(haushalt\w*|küchengerät\w*|staubsauger|saugroboter|wischroboter|kaffeevollautomat|kaffeemaschine|waschmaschine|trockner|kühlschrank|geschirrspüler|heißluftfritteuse|airfryer|mikrowelle|küchenmaschine|thermomix|dyson)\b/i,
  },
  {
    name: 'Collectibles',
    pattern: /\b(sammel\w*|lego|pokémon|pokemon|funko|trading ?card|tcg|figur\w*|modellbau|yu-?gi-?oh|one piece card|amiibo)\b/i,
  },
  {
    name: 'Electronics',
    pattern:
      /\b(elektronik|audio|tv|fernseher|oled|smartphone|handy|tablet|ipad|iphone|kopfhörer|headphones|earbuds|lautsprecher|soundbar|smartwatch|smart home|konsole|playstation|xbox|nintendo|e-?reader|beamer|powerbank)\b/i,
  },
]

export const SOURCE_LABELS: Record<string, string> = {
  mydealz: 'MyDealz',
  preisjaeger: 'Preisjäger (Pepper AT)',
  dealdoktor: 'DealDoktor',
  ebay: 'eBay Germany (Browse API)',
  keepa: 'Keepa (Amazon.de price history)',
}

/** Retailers with no public, permitted API. Deals from them are still found via the community feeds. */
export const UNSUPPORTED_SOURCES = [
  { name: 'Amazon Germany (direct)', reason: 'Product Advertising API needs an Amazon Associates account. Amazon deals are found via the community feeds and verified with Keepa.' },
  { name: 'MediaMarkt / Saturn', reason: 'No public product API; site is bot-protected. Covered via community feeds.' },
  { name: 'Alternate', reason: 'No public product API. Covered via community feeds.' },
  { name: 'OTTO', reason: 'Partner API is for sellers only. Covered via community feeds.' },
  { name: 'Kaufland', reason: 'Marketplace API is for sellers only. Covered via community feeds.' },
  { name: 'DealDoktor price history / idealo / Geizhals', reason: 'No public API. Price-comparison values mentioned in deal posts are used instead.' },
]
