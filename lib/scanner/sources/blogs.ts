import { XMLParser } from 'fast-xml-parser'

import {
  detectCondition,
  extractAsin,
  extractEan,
  fetchText,
  findClaimedOriginalPrice,
  findComparisonPrice,
  parsePrice,
  stripHtml,
} from '../parse'
import type { DealSource, RawDeal } from '../types'

// Generic RSS deal-blog source (MyTopDeals, Schnaeppchenfuchs).
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  isArray: (name) => name === 'item' || name === 'category',
})

type FeedItem = {
  title?: string
  link?: string
  pubDate?: string
  guid?: string | { '#text'?: string }
  category?: (string | { '#text'?: string })[]
  description?: string
  'content:encoded'?: string
  'media:content'?: { '@_url'?: string } | { '@_url'?: string }[]
  enclosure?: { '@_url'?: string; '@_type'?: string }
}

const OFFER_PRICE_RE =
  /(?:für|nur|ab|um|jetzt|statt\s+\S+\s+für)\s+(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?)\s*(?:€|EUR|Euro)/i
const TRAILING_PRICE_RE = /(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?)\s*€/

const MERCHANT_RE =
  /\b(?:bei|via|von)\s+(Amazon|eBay|MediaMarkt|Media Markt|Saturn|OTTO|Otto|Kaufland|Alternate|Lidl|Aldi|Netto|Galaxus|Cyberport|notebooksbilliger|Proshop|Mindfactory|Tink|Tchibo|Penny|Rewe|Douglas|Zalando|Mömax|IKEA|Obi|Hornbach|Bauhaus|Toom)\b/i

// Skip posts that are not single-product deals.
const SKIP_RE = /gewinnspiel|adventskalender|handyvertr|tarif|\bmtl\.|reise|urlaub|hotel|deals des tages|gutschein(?:code)?:?\s*\d+\s*%/i

function makeRssSource(id: string, url: string): DealSource {
  return {
    id,
    async fetchDeals() {
      const xml = await fetchText(url, 'application/rss+xml,application/xml;q=0.9')
      const items: FeedItem[] = parser.parse(xml)?.rss?.channel?.item ?? []
      const deals: RawDeal[] = []

      for (const item of items) {
        const title = item.title ? stripHtml(String(item.title)) : undefined
        const link = item.link?.trim()
        const guid = typeof item.guid === 'string' ? item.guid : item.guid?.['#text']
        const sourceId = guid?.match(/[?&]p=(\d+)/)?.[1] ?? guid ?? link
        if (!title || !link || !sourceId) continue
        if (SKIP_RE.test(title)) continue

        const html = item['content:encoded'] ?? item.description ?? ''
        const text = `${title}\n${stripHtml(html)}\n${html.match(/https?:\/\/[^\s"'<>]+/g)?.join('\n') ?? ''}`
        const price = parsePrice(
          title.match(OFFER_PRICE_RE)?.[1] ?? text.match(OFFER_PRICE_RE)?.[1] ?? title.match(TRAILING_PRICE_RE)?.[1],
        )
        const comparison = findComparisonPrice(text)
        const claimed = comparison ? undefined : findClaimedOriginalPrice(title) ?? findClaimedOriginalPrice(text)
        const asin = extractAsin(text)
        const merchant = text.match(MERCHANT_RE)?.[1]
        const media = Array.isArray(item['media:content']) ? item['media:content'][0] : item['media:content']
        const image =
          media?.['@_url'] ??
          (item.enclosure?.['@_type']?.startsWith('image') ? item.enclosure['@_url'] : undefined) ??
          html.match(/<img[^>]+src="([^"]+)"/i)?.[1]
        const publishedAt = item.pubDate ? new Date(item.pubDate) : undefined
        const fresh = !!publishedAt && Date.now() - publishedAt.getTime() < 3 * 3600_000
        const condition = detectCondition(text)
        const categories = (item.category ?? [])
          .map((c) => (typeof c === 'string' ? c : c?.['#text'] ?? ''))
          .filter(Boolean)

        deals.push({
          source: id,
          sourceId: String(sourceId),
          title,
          dealUrl: link,
          productUrl: asin ? `https://www.amazon.de/dp/${asin}` : link,
          imageUrl: image,
          sourceCategories: categories,
          merchant,
          seller: merchant,
          price,
          marketPrice: comparison ?? claimed,
          marketSource: comparison ? 'price_comparison_in_post' : claimed ? 'claimed_original_price' : undefined,
          text,
          asin,
          ean: extractEan(text),
          // German deal blogs post fresh retail offers from German shops: a post less than
          // 3 hours old is treated as live, shipping to Germany, and new unless it says otherwise.
          isLive: fresh,
          availability: fresh ? 'Fresh post (<3h)' : 'Not confirmed',
          shipsToGermany: 'yes',
          condition: condition.startsWith('Unknown') ? 'New (retail deal post)' : condition,
          publishedAt,
          notes: [],
        })
      }
      return deals
    },
  }
}

export const BLOG_FEEDS: [id: string, url: string][] = [
  // Only feeds that post real priced deals with a discount (tested 2026-12-18).
  ['mytopdeals', 'https://www.mytopdeals.net/feed/'],
  ['mytopdeals-amazon', 'https://www.mytopdeals.net/tag/amazon/feed/'],
  ['mytopdeals-preisfehler', 'https://www.mytopdeals.net/tag/preisfehler/feed/'],
  ['schnaeppchenfuchs', 'https://www.schnaeppchenfuchs.com/rss'],
  ['mydealz-preisfehler', 'https://www.mydealz.de/rss/gruppe/preisfehler'],
  ['mydealz-home', 'https://www.mydealz.de/rss/gruppe/home-living'],
  ['mydealz-smartphone', 'https://www.mydealz.de/rss/gruppe/smartphone'],
  ['monsterdealz', 'https://www.monsterdealz.de/feed/'],
  ['mein-deal', 'https://www.mein-deal.com/feed/'],
  ['mein-deal-preisfehler', 'https://www.mein-deal.com/category/preisfehler/feed/'],
  ['dealgott', 'https://www.dealgott.de/feed/'],
  ['dealgott-preisfehler', 'https://www.dealgott.de/category/preisfehler/feed/'],
  ['sparhamster', 'https://www.sparhamster.at/feed/'],
  ['mydealz-spielzeug', 'https://www.mydealz.de/rss/gruppe/spielzeug'],
  ['mydealz-apple', 'https://www.mydealz.de/rss/gruppe/apple'],
  ['mydealz-xbox', 'https://www.mydealz.de/rss/gruppe/xbox'],
  ['mydealz-playstation', 'https://www.mydealz.de/rss/gruppe/playstation'],
  ['mydealz-auto', 'https://www.mydealz.de/rss/gruppe/auto'],
  ['mydealz-garten', 'https://www.mydealz.de/rss/gruppe/garten'],
  ['mydealz-baumarkt', 'https://www.mydealz.de/rss/gruppe/baumarkt'],
  ['mydealz-uhren', 'https://www.mydealz.de/rss/gruppe/uhren'],
  ['mydealz-lego', 'https://www.mydealz.de/rss/gruppe/lego'],
  ['mydealz-smart-home', 'https://www.mydealz.de/rss/gruppe/smart-home'],
  ['mydealz-computer', 'https://www.mydealz.de/rss/gruppe/computer'],
  ['mydealz-haustier', 'https://www.mydealz.de/rss/gruppe/haustier'],
  ['pj-spielzeug', 'https://www.preisjaeger.at/rss/gruppe/spielzeug'],
  ['pj-sport', 'https://www.preisjaeger.at/rss/gruppe/sport'],
  ['pj-gaming', 'https://www.preisjaeger.at/rss/gruppe/gaming'],
  ['pj-computer', 'https://www.preisjaeger.at/rss/gruppe/computer'],
  ['pj-elektronik', 'https://www.preisjaeger.at/rss/gruppe/elektronik'],
  ['mein-deal-haushalt', 'https://www.mein-deal.com/category/haushalt/feed/'],
]

export const blogSources: DealSource[] = BLOG_FEEDS.map(([id, url]) => makeRssSource(id, url))
