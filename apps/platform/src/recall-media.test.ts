import { describe, expect, it, vi } from 'vitest'
import { deliverReplyWithArchivedFiles, type RecallMediaDeps } from './recall-media.js'

const ADDR = { platform: 'telegram', conversationId: '266412656' } as const

function makeDeps(overrides: Partial<RecallMediaDeps> = {}): RecallMediaDeps {
  return {
    findAttachment: vi.fn(async () => null),
    presignR2: vi.fn(async (uri) => `https://r2.signed/${encodeURIComponent(uri)}`),
    sendText: vi.fn(async () => {}),
    sendMediaByFileId: vi.fn(async () => {}),
    ...overrides
  }
}

describe('deliverReplyWithArchivedFiles', () => {
  it('sends text as-is when reply has no r2:// URIs', async () => {
    const deps = makeDeps()
    await deliverReplyWithArchivedFiles(deps, {
      address: ADDR,
      userId: '266412656',
      replyText: 'Halo dunia'
    })
    expect(deps.sendText).toHaveBeenCalledWith(ADDR, 'Halo dunia')
    expect(deps.findAttachment).not.toHaveBeenCalled()
    expect(deps.sendMediaByFileId).not.toHaveBeenCalled()
  })

  it('sends inline media by telegramFileId without presigning R2', async () => {
    const deps = makeDeps({
      findAttachment: vi.fn(async () => ({ sourceType: 'photo', telegramFileId: 'tg-file-1' }))
    })
    await deliverReplyWithArchivedFiles(deps, {
      address: ADDR,
      userId: '266412656',
      replyText: 'Ini screenshotnya r2://bucket/telegram/2026-12-26/shot.jpg'
    })
    expect(deps.sendText).toHaveBeenCalledWith(ADDR, 'Ini screenshotnya')
    expect(deps.sendMediaByFileId).toHaveBeenCalledWith('266412656', 'tg-file-1', 'photo')
    expect(deps.presignR2).not.toHaveBeenCalled()
  })

  it('falls back to presigned R2 link when telegramFileId is missing', async () => {
    const deps = makeDeps({
      findAttachment: vi.fn(async () => ({ sourceType: 'pdf', telegramFileId: null }))
    })
    await deliverReplyWithArchivedFiles(deps, {
      address: ADDR,
      userId: '266412656',
      replyText: 'Ini PDF-nya:\nr2://bucket/telegram/2026-12-26/doc.pdf'
    })
    expect(deps.sendMediaByFileId).not.toHaveBeenCalled()
    expect(deps.presignR2).toHaveBeenCalledWith('r2://bucket/telegram/2026-12-26/doc.pdf')
    expect(deps.sendText).toHaveBeenCalledWith(
      ADDR,
      expect.stringContaining('📄 doc.pdf — https://r2.signed/')
    )
  })

  it('falls back to presigned R2 link when sendMediaByFileId fails', async () => {
    const deps = makeDeps({
      findAttachment: vi.fn(async () => ({ sourceType: 'photo', telegramFileId: 'stale-file-id' })),
      sendMediaByFileId: vi.fn(async () => {
        throw new Error('Telegram sendPhoto failed: wrong file identifier')
      })
    })
    await deliverReplyWithArchivedFiles(deps, {
      address: ADDR,
      userId: '266412656',
      replyText: 'Ketemu nih r2://bucket/telegram/2026-12-26/old.jpg'
    })
    expect(deps.sendMediaByFileId).toHaveBeenCalledTimes(1)
    expect(deps.presignR2).toHaveBeenCalledWith('r2://bucket/telegram/2026-12-26/old.jpg')
    expect(deps.sendText).toHaveBeenNthCalledWith(1, ADDR, 'Ketemu nih')
    expect(deps.sendText).toHaveBeenNthCalledWith(
      2,
      ADDR,
      expect.stringContaining('📄 old.jpg — https://r2.signed/')
    )
  })

  it('uses fallback label when reply only contains an r2:// URI with inline media', async () => {
    const deps = makeDeps({
      findAttachment: vi.fn(async () => ({ sourceType: 'photo', telegramFileId: 'tg-only' }))
    })
    await deliverReplyWithArchivedFiles(deps, {
      address: ADDR,
      userId: '266412656',
      replyText: 'r2://bucket/telegram/2026-12-26/only.jpg'
    })
    expect(deps.sendText).toHaveBeenCalledWith(ADDR, '📎 Ini filenya:')
    expect(deps.sendMediaByFileId).toHaveBeenCalledWith('266412656', 'tg-only', 'photo')
  })
})
