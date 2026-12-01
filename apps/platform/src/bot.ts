import { telegram } from '@anvia/telegram'
import type { TelegramChannel } from '@anvia/telegram'
import type { ChannelEvent, ChannelMessageEvent, ChannelAddress, ChannelMessage } from '@anvia/channel'
import type { TelegramUpdate } from '@anvia/telegram'

export { imageDocumentMime } from './media.js'

export type BotDeps = {
  token: string
  onError?: (err: unknown, ctx: { operation: 'poll' | 'handle'; update?: TelegramUpdate }) => void
  onEvent: (event: ChannelEvent<TelegramUpdate>) => Promise<void>
}

export type { ChannelEvent, ChannelMessageEvent, ChannelAddress, ChannelMessage }

export function createBot(deps: BotDeps): TelegramChannel {
  return telegram({
    token: deps.token,
    polling: { timeoutSeconds: 25 },
    onError: deps.onError
  })
}

export async function runBot(bot: TelegramChannel, deps: BotDeps): Promise<{ stop: () => Promise<void> }> {
  await bot.start(deps.onEvent)
  return { stop: () => bot.stop() }
}

/** Telegram user id of the event sender, as string. */
export function senderId(event: ChannelEvent<TelegramUpdate>): string | null {
  if (!('sender' in event)) return null
  return event.sender.id
}

const TRANSIENT_SEND_ERROR = /request failed|HTTP 5\d\d|fetch failed|econnreset|etimedout|timeout|timed out/i

function isTransientSendError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'errorCode' in err && typeof err.errorCode === 'number') {
    return err.errorCode >= 500
  }
  return err instanceof Error && TRANSIENT_SEND_ERROR.test(err.message)
}

const SEND_RETRY_DELAYS_MS = [500, 1500] as const

/** Retry transient Telegram send failures (network drop / 5xx) without retrying 4xx (e.g. 400/403). */
export async function sendWithRetry(
  send: () => Promise<unknown>,
  delaysMs: readonly number[] = SEND_RETRY_DELAYS_MS
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await send()
      return
    } catch (err) {
      if (attempt >= delaysMs.length || !isTransientSendError(err)) throw err
      const delay = delaysMs[attempt]!
      console.warn(`[bot] sendMessage retry ${attempt + 1}/${delaysMs.length} in ${delay}ms: ${err instanceof Error ? err.message : err}`)
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}
