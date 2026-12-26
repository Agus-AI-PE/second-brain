import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3'

let cachedClient: { client: S3Client; bucket: string } | null = null

function getR2Client(): { client: S3Client; bucket: string } {
  if (cachedClient) return cachedClient
  const accountId = process.env.R2_ACCOUNT_ID
  if (!accountId) throw new Error('R2_ACCOUNT_ID is required')
  const accessKeyId = process.env.R2_ACCESS_KEY_ID
  if (!accessKeyId) throw new Error('R2_ACCESS_KEY_ID is required')
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY
  if (!secretAccessKey) throw new Error('R2_SECRET_ACCESS_KEY is required')
  const bucket = process.env.R2_BUCKET
  if (!bucket) throw new Error('R2_BUCKET is required')

  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey }
  })
  cachedClient = { client, bucket }
  return cachedClient
}

export function parseR2Uri(uri: string): { bucket: string; key: string; filename: string } | null {
  if (!uri.startsWith('r2://')) return null
  const withoutScheme = uri.slice('r2://'.length)
  const slash = withoutScheme.indexOf('/')
  if (slash <= 0 || slash === withoutScheme.length - 1) return null
  const bucket = withoutScheme.slice(0, slash)
  const key = withoutScheme.slice(slash + 1)
  const lastSlash = key.lastIndexOf('/')
  const filename = lastSlash === -1 ? key : key.slice(lastSlash + 1)
  if (!filename) return null
  return { bucket, key, filename }
}

export async function archiveToR2(key: string, data: Uint8Array, contentType: string): Promise<string> {
  const { client, bucket } = getR2Client()
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: data, ContentType: contentType }))
  return `r2://${bucket}/${key}`
}

export async function downloadFromR2(uri: string): Promise<{ bytes: Uint8Array; filename: string }> {
  const parsed = parseR2Uri(uri)
  if (!parsed) throw new Error(`Invalid R2 URI: ${uri}`)
  const { client } = getR2Client()
  const res = await client.send(new GetObjectCommand({ Bucket: parsed.bucket, Key: parsed.key }))
  if (!res.Body) throw new Error(`Empty R2 object body for ${uri}`)
  const bytes = await res.Body.transformToByteArray()
  return { bytes: new Uint8Array(bytes), filename: parsed.filename }
}
