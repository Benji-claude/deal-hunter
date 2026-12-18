import { pool } from '../lib/db'
import { stillBuyable } from '../lib/scanner/engine'
import { ensureWatchSchema, processBotCommands, tg } from '../lib/scanner/watchlist'
import { ensureAlertSchema, handleCallback, recheckAlerts } from '../lib/scanner/alerts'

// Always-on bot loop next to the scanner: answers commands and "Still available?" buttons
// within seconds (long polling) and rechecks alerted deals every 15 seconds.

const END = Date.now() + Number(process.env.BOT_MINUTES ?? 345) * 60_000
const RECHECK_MS = 60_000
const chatId = String(process.env.TELEGRAM_CHAT_ID ?? '')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Update = {
  update_id: number
  message?: { chat?: { id: number }; text?: string }
  callback_query?: { id: string; data?: string; message?: { message_id: number; chat?: { id: number }; text?: string; caption?: string } }
}

async function main() {
  if (!process.env.TELEGRAM_BOT_TOKEN || !chatId) return console.log('[bot] Telegram not configured')
  let client = await pool.connect()
  await ensureWatchSchema(client)
  await ensureAlertSchema(client)
  const state = await client.query("SELECT value FROM bot_state WHERE key='update_offset'")
  let offset = Number(state.rows[0]?.value ?? 0)
  client.release()
  await tg('setMyCommands', {
    commands: [
      { command: 'watch', description: 'Watch a keyword, e.g. /watch beamer max 50' },
      { command: 'unwatch', description: 'Stop watching a keyword' },
      { command: 'list', description: 'Show your watchlist' },
      { command: 'help', description: 'How the bot works' },
    ],
  })
  console.log('[bot] running')

  let lastRecheck = 0
  while (Date.now() < END) {
    try {
      const data = await tg('getUpdates', { offset, timeout: 5, allowed_updates: ['message', 'callback_query'] })
      const updates = (data?.result ?? []) as Update[]
      client = await pool.connect()
      try {
        if (updates.length) {
          offset = updates[updates.length - 1].update_id + 1
          await client.query(
            "INSERT INTO bot_state(key,value) VALUES('update_offset',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
            [String(offset)],
          )
          await processBotCommands(client, updates.filter((u) => u.message))
          for (const u of updates) {
            const cb = u.callback_query
            if (cb && String(cb.message?.chat?.id) === chatId) await handleCallback(client, cb, stillBuyable)
          }
        }
        if (Date.now() - lastRecheck > RECHECK_MS) {
          lastRecheck = Date.now()
          await recheckAlerts(client, stillBuyable)
        }
      } finally {
        client.release()
      }
    } catch (e) {
      console.error('[bot] loop error:', e instanceof Error ? e.message : 'unknown')
      await sleep(3000)
    }
  }
  await pool.end().catch(() => undefined)
}

void main()
