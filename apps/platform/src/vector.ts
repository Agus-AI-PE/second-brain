import { QdrantVectorClient } from '@anvia/qdrant'
import type { EmbeddedDocument, VectorMetadata } from '@anvia/core/embeddings'
import { vectorFilter } from '@anvia/core/vector-store'
import type { MemoryStatus } from '@second-brain/agent'

export const QDRANT_URL = process.env.QDRANT_URL ?? 'http://localhost:6333'
export const COLLECTION_NAME = process.env.QDRANT_COLLECTION ?? 'memories'
export const EMBED_DIM = Number(process.env.EMBED_DIM ?? 2048)

const client = new QdrantVectorClient({ url: QDRANT_URL })

export const memoryStore = client.vectorStore<string, MemoryMeta>({
  collectionName: COLLECTION_NAME,
  dimensions: EMBED_DIM,
  metric: 'cosine'
})

export type MemoryMeta = {
  userId: string
  memoryId: string
  sourceType: string
  sourceUrl: string | null
  createdAt: string
  createdAtMs?: number
  embeddingModel?: string
  status?: MemoryStatus
  blockerReason?: string | null
}

export type VectorSearchFilters = {
  sourceType?: string
  createdAfter?: Date
  createdBefore?: Date
  status?: MemoryStatus
  includeDone?: boolean
}

export async function upsertMemoryVector(
  memoryId: string,
  content: string,
  vector: number[],
  meta: MemoryMeta
): Promise<void> {
  await memoryStore.ensure()
  const doc: EmbeddedDocument<string, MemoryMeta> = {
    id: memoryId,
    document: content,
    metadata: meta,
    embeddings: [{ document: content, vector }]
  }
  await memoryStore.upsert({ documents: [doc] })
}

export async function deleteMemoryVector(memoryId: string): Promise<void> {
  await memoryStore.delete({ documentIds: [memoryId] })
}

export async function searchMemoryVectors(
  vector: number[],
  userId: string,
  topK = 5,
  filters?: VectorSearchFilters
): Promise<Array<{ id: string; content: string; score: number; meta: MemoryMeta | undefined }>> {
  await memoryStore.ensure()
  const filter = filters?.sourceType
    ? vectorFilter.and(
        vectorFilter.eq('userId', userId),
        vectorFilter.eq('sourceType', filters.sourceType)
      )
    : vectorFilter.eq('userId', userId)

  // Date bounds are post-filtered via ISO meta.createdAt so legacy points
  // indexed before `createdAtMs` existed still match accurately.
  const hasDateBounds = Boolean(filters?.createdAfter || filters?.createdBefore)
  const fetchLimit = hasDateBounds ? Math.max(topK * 4, 25) : topK

  const results = await memoryStore.search({
    vector,
    topK: fetchLimit,
    filter
  })

  const afterMs = filters?.createdAfter?.getTime()
  const beforeMs = filters?.createdBefore?.getTime()
  const excludeDone = !filters?.includeDone && filters?.status !== 'DONE'

  return results
    .map((r) => ({
      id: r.id,
      content: r.document,
      score: r.score,
      meta: r.metadata as MemoryMeta | undefined
    }))
    .filter((r) => {
      if (excludeDone && r.meta?.status === 'DONE') return false
      if (!hasDateBounds) return true
      const ts = r.meta?.createdAtMs ?? (r.meta?.createdAt ? Date.parse(r.meta.createdAt) : Number.NaN)
      if (Number.isNaN(ts)) return false
      if (afterMs !== undefined && ts < afterMs) return false
      if (beforeMs !== undefined && ts > beforeMs) return false
      return true
    })
    .slice(0, topK)
}

export type { VectorMetadata }
