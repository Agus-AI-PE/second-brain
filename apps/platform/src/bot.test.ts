import { describe, expect, it, vi } from 'vitest'
import { detectIntent } from '@second-brain/agent'
import { sendWithRetry } from './bot.js'

describe('agent package integration', () => {
  it('exports intent detection consumable from platform', () => {
    expect(detectIntent('simpan catatan ini')).toBe('save')
  })
})

describe('sendWithRetry', () => {
  it('retries transient Telegram request failures up to configured attempts', async () => {
    const send = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('Telegram sendMessage failed: request failed'))
      .mockRejectedValueOnce(new Error('Telegram sendMessage failed: received invalid JSON (HTTP 502)'))
      .mockResolvedValueOnce(undefined)

    await sendWithRetry(send, [0, 0])
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('does not retry permanent 4xx Telegram errors', async () => {
    const err = Object.assign(new Error('Telegram sendMessage failed: Forbidden: bot was blocked'), { errorCode: 403 })
    const send = vi.fn<() => Promise<void>>().mockRejectedValue(err)

    await expect(sendWithRetry(send, [0, 0])).rejects.toThrow(/Forbidden/)
    expect(send).toHaveBeenCalledTimes(1)
  })
})
