import 'server-only'

import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool } from '@/lib/db'
import { SCAN_LIMITS, SCAN_RULES } from './config'
import { extractModel, fetchText, mapWithConcurrency, matchCategory, mentionsPriceError, normalizeTitle } from './parse'
import { mydealzSource, preisjaegerSource } from './sources/pepper'
import { dealDoktorSource } from './sources/dealdoktor'
import { ebaySource } from './sources/ebay'
import { blogSources } from './sources/blogs'
import { getKeepaHistory, keepaConfigured } from './keepa'
import type { DealSource, RawDeal } from './types'
import { sendDealAlert } from '@/lib/telegram'
import { ensureWatchSchema, loadWatchlist, matchWatch, watchAlertLimit } from './watchlist'
import { ensureAlertSchema, recordAlert } from './alerts'
import { extractShopPrice, getShopPage, priceTooHigh } from './shop-price'

const sources: DealSource[] = [mydealzSource, dealDoktorSource, preisjaegerSource, ebaySource, ...blogSources]

function stockText(deal: RawDeal) {
  const n = deal.text.match(/nur\s+noch\s+(\d+)\s+(?:st(?:ü|ue)ck\s+)?(?:auf\s+lager|verf(?:ü|ue)gbar)/i)?.[1] ?? deal.text.match(/(\d+)\s+(?:verf(?:ü|ue)gbar|available|auf\s+lager)/i)?.[1]
  if (n) return `Nur noch ${n} auf Lager`
  return deal.availability
}

const JUNK_RE = /leasing|leasen|jahresabo|\babo\b|abonnement|e-paper|zeitschrift|magazin|google play|app store|handyvertrag|vertrag|tarif|kreuzfahrt|reise|hotel|flug|urlaub|mtl\.|monatlich|\/\s*monat|pro monat|im monat|grundgeb|laufzeit|freenet|allnet|datenvolumen|esim|sim-?karte|klarmobil|congstar|mobilcom|winsim|fraenk|finanzierung|ratenzahlung/i

const GONE_RE = /abgelaufen|ausverkauft|nicht mehr (?:verf(?:ü|ue)gbar|erh(?:ä|ae)ltlich|lieferbar|bestellbar)|derzeit nicht verf(?:ü|ue)gbar|currently unavailable|deal (?:ist )?(?:vorbei|beendet)|leider vorbei|vergriffen|nicht auf lager|expired/i

/** Last check right before alerting: is the offer still buyable? Unknown counts as buyable. */
export async function stillBuyable(deal: { dealUrl: string; asin?: string; productUrl?: string; price?: number }): Promise<boolean> {
  try {
    const html = await fetchText(deal.dealUrl)
    // MyDealz/Preisjaeger deal pages carry expiry flags in their page state.
    if (/"isExpired":true|"isMaybeExpired":true/.test(html)) return false
    // Blog posts: check only the article itself, not sidebars with other deals.
    const article = html.match(/<article[\s\S]*?<\/article>/i)?.[0]
    if (article && GONE_RE.test(article.replace(/<[^>]+>/g, ' ').slice(0, 4000))) return false
  } catch { /* deal page unreachable: fall through */ }
  // Open the shop itself: sold out there, or the price there is far above the deal price
  // (deal ended, e.g. 175 € on MyDealz but 1000 € on Amazon) -> not buyable.
  const thread = deal.dealUrl.match(/^(https:\/\/www\.(?:mydealz\.de|preisjaeger\.at))\/deals\/.*-(\d+)(?:[/?#]|$)/)
  const shopUrl = deal.asin ? `https://www.amazon.de/dp/${deal.asin}`
    : deal.productUrl && deal.productUrl !== deal.dealUrl ? deal.productUrl
    : thread ? `${thread[1]}/visit/threadmain/${thread[2]}` : undefined
  if (shopUrl) {
    const shop = await getShopPage(shopUrl)
    if (shop) {
      if (/amazon\./.test(shop.url) && /Derzeit nicht verf(?:ü|ue)gbar|Currently unavailable/i.test(shop.html)) return false
      if (priceTooHigh(deal.price, extractShopPrice(shop.html, shop.url))) return false
    }
  }
  return true
}

const TRUSTED_MARKETS = new Set(['keepa_90d_avg', 'community_next_best_price', 'price_comparison_in_post'])
function identity(deal: RawDeal) {
  const product = deal.asin ? `asin:${deal.asin}` : deal.ean ? `ean:${deal.ean}` : extractModel(deal.title) ? `model:${extractModel(deal.title)}` : `title:${normalizeTitle(deal.title)}`
  return createHash('sha256').update(product).digest('hex')
}

function assess(deal: RawDeal, history?: Awaited<ReturnType<typeof getKeepaHistory>>) {
  const marketPrice = history?.avg90 ?? deal.marketPrice
  const marketSource = history?.avg90 ? 'keepa_90d_avg' : deal.marketSource
  const discountRaw = marketPrice && deal.price && marketPrice > deal.price ? (1 - deal.price / marketPrice) * 100 : undefined
  const discount = discountRaw === undefined ? undefined : Math.round(discountRaw * 10) / 10
  const reasons: string[] = []
  if (!deal.price || deal.price <= 0) reasons.push('Current price not identified')
  // Posts flagged as a price error (Preisfehler) may use the normal/UVP price they quote.
  const priceError = mentionsPriceError(deal.text) && marketSource === 'claimed_original_price'
  if (!marketPrice || !marketSource || (!TRUSTED_MARKETS.has(marketSource) && !priceError)) reasons.push('No defensible market price (90-day Keepa average or MyDealz page comparator required)')
  if (deal.isLive !== true) reasons.push('Offer not confirmed live on the source page')
  if (deal.shipsToGermany !== 'yes') reasons.push('Germany delivery not confirmed')
  if (/used|gebraucht|refurb|b-ware/i.test(deal.condition ?? '')) reasons.push('Not new (used/refurbished)')
  if (discountRaw === undefined || discountRaw < SCAN_RULES.minDiscountPct) reasons.push(`Discount below ${SCAN_RULES.minDiscountPct}% or unavailable`)
  if (deal.price !== undefined && deal.price > SCAN_RULES.maxEligiblePrice) reasons.push(`Price exceeds €${SCAN_RULES.maxEligiblePrice}`)
  if (marketPrice !== undefined && marketPrice < SCAN_RULES.minOriginalPrice) reasons.push(`Normal price below €${SCAN_RULES.minOriginalPrice}`)
  if (JUNK_RE.test(deal.title)) reasons.push('Not a product deal (subscription, contract, travel, app)')
  return { marketPrice, marketSource, discount, verified: reasons.length === 0, reasons }
}

async function ensureSchema(client: PoolClient) {
  await client.query(`CREATE TABLE IF NOT EXISTS deals (
    id BIGSERIAL PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL, dedupe_key TEXT NOT NULL,
    title TEXT NOT NULL, deal_url TEXT NOT NULL, product_url TEXT, image_url TEXT, source_category TEXT,
    matched_category TEXT, merchant TEXT, seller TEXT, price NUMERIC(12,2), market_price NUMERIC(12,2),
    market_source TEXT, discount_pct NUMERIC(5,1), currency TEXT NOT NULL DEFAULT 'EUR', condition TEXT,
    availability TEXT, shipping TEXT, ships_to_germany TEXT NOT NULL DEFAULT 'unknown', asin TEXT, ean TEXT,
    model TEXT, price_history JSONB, verification_status TEXT NOT NULL DEFAULT 'unverified',
    verification_notes TEXT, purchase_status TEXT NOT NULL DEFAULT 'disabled', qualifies BOOLEAN NOT NULL DEFAULT FALSE,
    reject_reason TEXT, alerted_at TIMESTAMPTZ, alert_error TEXT, published_at TIMESTAMPTZ,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(source, source_id))`)
  await client.query(`CREATE INDEX IF NOT EXISTS deals_dedupe_key_idx ON deals(dedupe_key)`)
  await client.query(`CREATE TABLE IF NOT EXISTS scans (
    id BIGSERIAL PRIMARY KEY, trigger TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running',
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_at TIMESTAMPTZ, items_seen INT NOT NULL DEFAULT 0,
    new_items INT NOT NULL DEFAULT 0, qualifying INT NOT NULL DEFAULT 0, alerts_sent INT NOT NULL DEFAULT 0,
    errors INT NOT NULL DEFAULT 0, error TEXT)`)
  await client.query(`CREATE TABLE IF NOT EXISTS scan_events (
    id BIGSERIAL PRIMARY KEY, scan_id BIGINT NOT NULL REFERENCES scans(id), source TEXT NOT NULL,
    kind TEXT NOT NULL, message TEXT, items INT, duration_ms INT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
  await ensureWatchSchema(client)
  await ensureAlertSchema(client)
}

export async function runScan(trigger = 'manual') {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not configured')
  const client = await pool.connect()
  const started = Date.now()
  let scanId: number | undefined
  try {
    await client.query('SELECT pg_advisory_lock(847261930)')
    await ensureSchema(client)
    const scan = await client.query('INSERT INTO scans(trigger) VALUES($1) RETURNING id', [trigger])
    scanId = Number(scan.rows[0].id)
    const deadline = started + SCAN_LIMITS.timeBudgetMs
    const errors: string[] = []
    const events: { source: string; kind: string; message?: string; durationMs?: number }[] = []
    const logError = (source: string, kind: string, message: string) => {
      errors.push(`${source}: ${message}`)
      events.push({ source, kind, message: message.slice(0, 500) })
    }
    const perSource = await Promise.all(sources.map(async (source) => {
      const before = Date.now()
      const missing = source.missingConfig?.()
      if (missing) {
        events.push({ source: source.id, kind: 'skipped', message: missing })
        return [] as RawDeal[]
      }
      try { return await source.fetchDeals({ deadline, logError }) }
      catch (e) { logError(source.id, 'fetch_error', e instanceof Error ? e.message : 'Feed failed'); return [] as RawDeal[] }
      finally { events.push({ source: source.id, kind: 'fetch', durationMs: Date.now()-before }) }
    }))
    let raw = perSource.flat()
    const seen = new Set<string>()
    raw = raw.filter(d => { const key = `${d.source}:${d.sourceId}`; if (seen.has(key)) return false; seen.add(key); return true })
    // Newest posts first, so fresh deals from every source are checked inside the time budget.
    raw.sort((x, y) => (y.publishedAt?.getTime() ?? 0) - (x.publishedAt?.getTime() ?? 0))
    const sourceById = new Map(sources.map(s => [s.id,s]))
    const enrichCounts = new Map<string, number>()
    raw = await mapWithConcurrency(raw.slice(0, 400), SCAN_LIMITS.detailConcurrency, async deal => {
      const source = sourceById.get(deal.source)
      const count = enrichCounts.get(deal.source) ?? 0
      if (!source?.enrich || !source.shouldEnrich?.(deal) || count >= Math.min(source.maxEnrich ?? SCAN_LIMITS.maxDetailFetchesPerSource, SCAN_LIMITS.maxDetailFetchesPerSource) || Date.now() >= deadline) return deal
      enrichCounts.set(deal.source, count + 1)
      try { return await source.enrich(deal, { deadline, logError }) }
      catch { return { ...deal, notes: [...deal.notes, 'Source detail could not be checked'] } }
    })
    // Watchlist: alert on any live deal matching a /watch keyword, at any discount.
    let watchSent = 0
    try {
      const watch = await loadWatchlist(client)
      for (const deal of raw) {
        if (watchSent >= watchAlertLimit || Date.now() >= deadline - 20000) break
        const w = matchWatch(deal, watch)
        if (!w || assess(deal).verified) continue
        const key = identity(deal)
        const claim = await client.query('INSERT INTO watch_alerts(deal_key,keyword) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING 1', [key, w.keyword])
        if (!claim.rowCount || !(await stillBuyable(deal))) continue
        const a = assess(deal)
        const sent = await sendDealAlert({ title: deal.title, url: deal.dealUrl, store: deal.merchant, price: deal.price, originalPrice: a.marketPrice, currency: 'EUR', imageUrl: deal.imageUrl, stock: stockText(deal), notes: `👀 Watchlist match: "${w.keyword}"${mentionsPriceError(deal.text) ? ' · PREISFEHLER!' : ''}` })
        if (sent.ok) { watchSent++; await recordAlert(client, sent.messageId, deal) }
        else await client.query('DELETE FROM watch_alerts WHERE deal_key=$1', [key])
      }
    } catch (e) { logError('watchlist', 'watch_error', e instanceof Error ? e.message : 'Watchlist failed') }
    // Check qualifying deals first so alerts go out even if the time budget runs out.
    raw.sort((x, y) => Number(assess(y).verified) - Number(assess(x).verified))
    let added = 0, qualifying = 0, alerts = watchSent
    let keepaChecks = 0
    for (const deal of raw) {
      if (Date.now() >= deadline - 9000) break
      let history
      if (deal.asin && keepaConfigured() && keepaChecks < SCAN_LIMITS.maxDetailFetchesPerSource) { keepaChecks++; try { history = await getKeepaHistory(deal.asin) } catch { /* Optional evidence source */ } }
      const a = assess(deal, history)
      const model = extractModel(deal.title)
      const dedupeKey = identity(deal)
      const matchedCategory = matchCategory([deal.title, ...deal.sourceCategories], Boolean(deal.isTrending))
      const verification = a.verified ? 'verified' : 'unverified'
      const result = await client.query(`INSERT INTO deals(source,source_id,dedupe_key,title,deal_url,product_url,image_url,source_category,matched_category,merchant,seller,price,market_price,market_source,discount_pct,condition,availability,shipping,ships_to_germany,asin,ean,model,price_history,verification_status,verification_notes,purchase_status,qualifies,reject_reason,published_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,'disabled',$26,$27,$28)
        ON CONFLICT(source,source_id) DO UPDATE SET last_seen_at=NOW(), title=EXCLUDED.title, price=EXCLUDED.price,market_price=EXCLUDED.market_price,market_source=EXCLUDED.market_source,discount_pct=EXCLUDED.discount_pct,verification_status=EXCLUDED.verification_status,verification_notes=EXCLUDED.verification_notes,qualifies=EXCLUDED.qualifies,reject_reason=EXCLUDED.reject_reason,availability=EXCLUDED.availability,shipping=EXCLUDED.shipping,ships_to_germany=EXCLUDED.ships_to_germany
      RETURNING (xmax=0) AS inserted, id, alerted_at`, [deal.source,deal.sourceId,dedupeKey,deal.title,deal.dealUrl,deal.productUrl,deal.imageUrl,deal.sourceCategories.join(', ').slice(0,500),matchedCategory,deal.merchant,deal.seller,deal.price,a.marketPrice,a.marketSource,a.discount,deal.condition,deal.availability,deal.shipping,deal.shipsToGermany,deal.asin,deal.ean,model,history ?? null,verification,a.reasons.join('; ').slice(0,1000),a.verified,a.reasons.join('; ').slice(0,1000),deal.publishedAt ?? null])
      if (result.rows[0]?.inserted) added++
      if (a.verified) qualifying++
      const row = result.rows[0]
      const alreadyAlerted = row.alerted_at && Date.now() - new Date(row.alerted_at).getTime() < SCAN_RULES.realertAfterDays * 86400_000
      const duplicateProduct = await client.query('SELECT 1 FROM deals WHERE dedupe_key=$1 AND id<>$2 AND alerted_at IS NOT NULL LIMIT 1',[dedupeKey,row.id])
      if (a.verified && !alreadyAlerted && !duplicateProduct.rowCount && alerts < SCAN_RULES.maxAlertsPerScan) {
        if (!(await stillBuyable(deal))) {
          await client.query('UPDATE deals SET alert_error=$2 WHERE id=$1',[row.id,'no longer buyable'])
          continue
        }
        const sent = await sendDealAlert({ title: deal.title, url: deal.dealUrl, store: deal.merchant, price: deal.price, originalPrice: a.marketPrice, currency: 'EUR', imageUrl: deal.imageUrl, stock: stockText(deal), notes: `${mentionsPriceError(deal.text) ? 'PREISFEHLER! ' : ''}Verified ${a.discount}% below ${a.marketSource}; Germany delivery confirmed. Quantity limit: ${SCAN_RULES.maxQuantity}. Purchase/checkout is disabled.` })
        if (sent.ok) { alerts++; await client.query('UPDATE deals SET alerted_at=NOW(),alert_error=NULL WHERE id=$1',[row.id]); await recordAlert(client, sent.messageId, deal) }
        else {
          await client.query('UPDATE deals SET alert_error=$2 WHERE id=$1',[row.id,sent.reason])
          logError('telegram', 'alert_error', `Telegram delivery failed (${sent.reason})`)
        }
      }
    }
    for (const event of events) {
      await client.query(
        'INSERT INTO scan_events(scan_id,source,kind,message,duration_ms) VALUES($1,$2,$3,$4,$5)',
        [scanId,event.source,event.kind,event.message ?? null,event.durationMs ?? null],
      )
    }
    await client.query("UPDATE scans SET status=$2,finished_at=NOW(),items_seen=$3,new_items=$4,qualifying=$5,alerts_sent=$6,errors=$7 WHERE id=$1",[scanId,errors.length?'partial':'complete',raw.length,added,qualifying,alerts,errors.length])
    return { scanId, status: errors.length ? 'partial' : 'complete', itemsSeen: raw.length, newItems: added, qualifying, alertsSent: alerts, errors }
  } catch (error) {
    if (scanId) await client.query("UPDATE scans SET status='failed',finished_at=NOW(),error=$2 WHERE id=$1",[scanId,error instanceof Error?error.message:'Scan failed']).catch(()=>{})
    throw error
  } finally {
    await client.query('SELECT pg_advisory_unlock(847261930)').catch(()=>{})
    client.release()
  }
}
