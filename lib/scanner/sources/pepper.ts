import { XMLParser } from 'fast-xml-parser'

import {
  detectCondition,
  extractAsin,
  extractAssignedJson,
  extractEan,
  fetchText,
  findClaimedOriginalPrice,
  findComparisonPrice,
  matchCategory,
  mentionsPriceError,
  parsePrice,
  stripHtml,
} from '../parse'
import type { DealSource, RawDeal } from '../types'

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  isArray: (name) => name === 'item' || name === 'category',
})

type PepperItem = {
  title?: string
  link?: string
  pubDate?: string
  description?: string
  category?: string[]
  'pepper:merchant'?: { '@_name'?: string; '@_price'?: string }
  'media:content'?: { '@_url'?: string }
}

type ThreadDetail = {
  threadId?: string
  title?: string
  price?: number | null
  nextBestPrice?: number | null
  isExpired?: boolean
  isMaybeExpired?: boolean
  isLocal?: boolean
  isTrending?: boolean
  temperature?: number
  linkHost?: string
  shipping?: { price?: number | null; isFree?: boolean }
  merchant?: { merchantName?: string } | null
  groups?: { threadGroupName?: string }[]
  mainImage?: { path?: string; name?: string }
}

type PepperSite = {
  id: string
  origin: string
  imageHost: string
  feeds: string[]
  shipsToGermany: 'yes' | 'unknown'
  /** Whether deal pages embed `window.__INITIAL_STATE__` with thread data. */
  hasDetailState: boolean
}

function largerImage(url?: string) {
  return url?.replace(/\/re\/\d+x\d+\/qt\/\d+\//, '/re/768x768/qt/60/')
}

function shippingLabel(shipping: ThreadDetail['shipping']) {
  if (!shipping) return undefined
  if (shipping.isFree) return 'Free shipping'
  if (typeof shipping.price === 'number' && shipping.price > 0) return `Shipping €${shipping.price.toFixed(2)}`
  return 'Shipping cost not stated'
}

function toRawDeal(site: PepperSite, item: PepperItem): RawDeal | undefined {
  const link = item.link?.trim()
  const title = item.title?.trim()
  const id = link?.match(/-(\d+)(?:[/?#]|$)/)?.[1]
  if (!link || !title || !id) return undefined

  const descriptionHtml = item.description ?? ''
  const text = `${title}\n${stripHtml(descriptionHtml)}\n${descriptionHtml.match(/https?:\/\/[^\s"'<>]+/g)?.join('\n') ?? ''}`
  const merchant = item['pepper:merchant']?.['@_name']
  const price = parsePrice(item['pepper:merchant']?.['@_price'])
  const asin = extractAsin(text)
  const comparison = findComparisonPrice(text)
  const claimed = comparison ? undefined : findClaimedOriginalPrice(text)

  return {
    source: site.id,
    sourceId: id,
    title,
    dealUrl: link,
    productUrl: asin ? `https://www.amazon.de/dp/${asin}` : `${site.origin}/visit/threadmain/${id}`,
    imageUrl: largerImage(item['media:content']?.['@_url']),
    sourceCategories: item.category ?? [],
    merchant,
    seller: merchant,
    price,
    marketPrice: comparison ?? claimed,
    marketSource: comparison ? 'price_comparison_in_post' : claimed ? 'claimed_original_price' : undefined,
    text,
    asin,
    ean: extractEan(text),
    availability: 'Not confirmed',
    shipsToGermany: site.shipsToGermany,
    condition: detectCondition(text),
    publishedAt: item.pubDate ? new Date(item.pubDate) : undefined,
    notes: [],
  }
}

function createPepperSource(site: PepperSite): DealSource {
  return {
    id: site.id,
    maxEnrich: 25,
    async fetchDeals() {
      const byId = new Map<string, RawDeal>()
      const results = await Promise.all(site.feeds.map(async (feed) => {
        try {
          const xml = await fetchText(feed, 'application/rss+xml,application/xml;q=0.9')
          const items: PepperItem[] = parser.parse(xml)?.rss?.channel?.item ?? []
          return { feed, items, error: undefined as string | undefined }
        } catch (error) {
          return { feed, items: [] as PepperItem[], error: error instanceof Error ? error.message : 'failed' }
        }
      }))
      const errors = results.filter((result) => result.error).map((result) => `${result.feed}: ${result.error}`)
      for (const { items } of results) {
        for (const item of items) {
          const deal = toRawDeal(site, item)
          if (deal && !byId.has(deal.sourceId)) byId.set(deal.sourceId, deal)
        }
      }
      if (byId.size === 0 && errors.length > 0) throw new Error(errors.join('; '))
      return [...byId.values()]
    },
    shouldEnrich: (deal) =>
      site.hasDetailState &&
      (!deal.marketPrice || Boolean(matchCategory([deal.title, ...deal.sourceCategories], false)) || mentionsPriceError(deal.text)),
    async enrich(deal) {
      if (!site.hasDetailState) return deal
      const html = await fetchText(deal.dealUrl)
      const state = extractAssignedJson(html, 'window.__INITIAL_STATE__') as { threadDetail?: ThreadDetail } | undefined
      const t = state?.threadDetail
      if (!t || String(t.threadId) !== deal.sourceId) {
        return { ...deal, notes: [...deal.notes, 'Deal page data unavailable'] }
      }

      const price = typeof t.price === 'number' ? t.price : deal.price
      const nextBest = typeof t.nextBestPrice === 'number' && t.nextBestPrice > 0 ? t.nextBestPrice : undefined
      const groups = (t.groups ?? []).map((g) => g.threadGroupName).filter((g): g is string => Boolean(g))
      const live = !t.isExpired && !t.isMaybeExpired
      const image =
        t.mainImage?.path && t.mainImage.name
          ? `${site.imageHost}/${t.mainImage.path}/${t.mainImage.name}/re/768x768/qt/60/${t.mainImage.name}.jpg`
          : deal.imageUrl
      const asin = deal.asin ?? (t.linkHost?.includes('amazon') ? undefined : undefined)

      return {
        ...deal,
        price,
        marketPrice: nextBest ?? deal.marketPrice,
        marketSource: nextBest ? 'community_next_best_price' : deal.marketSource,
        merchant: t.merchant?.merchantName ?? deal.merchant ?? t.linkHost,
        seller: t.merchant?.merchantName ?? deal.seller ?? t.linkHost,
        sourceCategories: [...new Set([...deal.sourceCategories, ...groups])],
        isLive: live,
        availability: !live ? 'Expired' : t.isMaybeExpired ? 'Possibly expired (reported)' : 'Live (confirmed on deal page)',
        shipping: shippingLabel(t.shipping),
        shipsToGermany:
          t.isLocal
            ? 'unknown'
            : t.shipping?.isFree === true || typeof t.shipping?.price === 'number'
              ? 'yes'
              : 'unknown',
        isTrending: Boolean(t.isTrending) || (t.temperature ?? 0) >= 500,
        imageUrl: image,
        asin,
        detailChecked: true,
        notes: t.isLocal ? [...deal.notes, 'Local/in-store offer'] : deal.notes,
      }
    },
  }
}

export const mydealzSource = createPepperSource({
  id: 'mydealz',
  origin: 'https://www.mydealz.de',
  imageHost: 'https://static.mydealz.de',
  feeds: ['https://www.mydealz.de/rss/alles', 'https://www.mydealz.de/rss/trending', 'https://www.mydealz.de/rss/hot', 'https://www.mydealz.de/rss/gruppe/preisfehler', 'https://www.mydealz.de/rss/gruppe/elektronik', 'https://www.mydealz.de/rss/gruppe/gaming', 'https://www.mydealz.de/rss/gruppe/home-living', 'https://www.mydealz.de/rss/gruppe/smartphone', 'https://www.mydealz.de/rss/gruppe/spielzeug', 'https://www.mydealz.de/rss/gruppe/apple', 'https://www.mydealz.de/rss/gruppe/xbox', 'https://www.mydealz.de/rss/gruppe/playstation', 'https://www.mydealz.de/rss/gruppe/auto', 'https://www.mydealz.de/rss/gruppe/garten', 'https://www.mydealz.de/rss/gruppe/baumarkt', 'https://www.mydealz.de/rss/gruppe/uhren', 'https://www.mydealz.de/rss/gruppe/lego', 'https://www.mydealz.de/rss/gruppe/smart-home', 'https://www.mydealz.de/rss/gruppe/computer', 'https://www.mydealz.de/rss/gruppe/haustier'],
  shipsToGermany: 'unknown',
  hasDetailState: true,
})

export const preisjaegerSource = createPepperSource({
  id: 'preisjaeger',
  origin: 'https://www.preisjaeger.at',
  imageHost: 'https://static.preisjaeger.at',
  feeds: ['https://www.preisjaeger.at/rss/alle', 'https://www.preisjaeger.at/rss/trends', 'https://www.preisjaeger.at/rss/hot', 'https://www.preisjaeger.at/rss/gruppe/preisfehler', 'https://www.preisjaeger.at/rss/gruppe/spielzeug', 'https://www.preisjaeger.at/rss/gruppe/sport', 'https://www.preisjaeger.at/rss/gruppe/gaming', 'https://www.preisjaeger.at/rss/gruppe/computer', 'https://www.preisjaeger.at/rss/gruppe/elektronik'],
  shipsToGermany: 'unknown',
  hasDetailState: false,
})
