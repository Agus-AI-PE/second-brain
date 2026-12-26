import type { ChannelAddress } from '@anvia/channel'

export type RecallMediaDeps = {
  findAttachment: (
    userId: string,
    sourceUrl: string
  ) => Promise<{ sourceType: string; telegramFileId: string | null } | null>
  presignR2: (uri: string) => Promise<string | null>
  sendText: (address: ChannelAddress, text: string) => Promise<void>
  sendMediaByFileId: (
    chatId: string,
    fileId: string,
    kind: 'photo' | 'document'
  ) => Promise<void>
}

export async function deliverReplyWithArchivedFiles(
  deps: RecallMediaDeps,
  input: { address: ChannelAddress; userId: string; replyText: string }
): Promise<void> {
  const { address, userId, replyText } = input
  const r2Uris = [...new Set([...replyText.matchAll(/r2:\/\/[^\s)\]]+/g)].map((m) => m[0]))].slice(0, 3)
  if (r2Uris.length === 0) {
    await deps.sendText(address, replyText)
    return
  }

  let cleanReply = replyText
  for (const uri of r2Uris) {
    cleanReply = cleanReply.split(uri).join('')
  }
  cleanReply = cleanReply.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()

  const resolved = await Promise.all(
    r2Uris.map(async (uri) => {
      const filename = uri.slice(uri.lastIndexOf('/') + 1)
      const meta = await deps.findAttachment(userId, uri)
      const telegramFileId = meta?.telegramFileId ?? null
      const kind: 'photo' | 'document' = meta?.sourceType === 'photo' ? 'photo' : 'document'
      const presignedUrl = telegramFileId ? null : await deps.presignR2(uri)
      return { uri, filename, telegramFileId, kind, presignedUrl }
    })
  )

  const links = resolved
    .filter((f) => !f.telegramFileId && f.presignedUrl)
    .map((f) => `📄 ${f.filename} — ${f.presignedUrl}`)
  const inlineFiles = resolved.filter((f) => Boolean(f.telegramFileId))

  if (links.length > 0) {
    cleanReply = cleanReply ? `${cleanReply}\n\n${links.join('\n')}` : links.join('\n')
  }

  const textToSend = cleanReply || (inlineFiles.length > 0 ? '📎 Ini filenya:' : '')
  if (textToSend) {
    await deps.sendText(address, textToSend)
  }

  for (const file of inlineFiles) {
    try {
      await deps.sendMediaByFileId(address.conversationId, file.telegramFileId!, file.kind)
    } catch (err) {
      console.warn(`[bot] sendMediaByFileId failed for ${file.filename}, falling back to R2 link: ${err instanceof Error ? err.message : err}`)
      const fallbackUrl = await deps.presignR2(file.uri)
      if (fallbackUrl) {
        await deps.sendText(address, `📄 ${file.filename} — ${fallbackUrl}`)
      }
    }
  }
}
