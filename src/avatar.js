import { getBlob } from './db.js'

const AVATAR_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const MAX_AVATAR_BYTES = 512 * 1024

export function avatarError(db, userId, blobId, field) {
  if (blobId === null) return null
  if (typeof blobId !== 'string' || !blobId) return `invalid_${field}`
  const blob = getBlob(db, blobId)
  if (!blob || blob.owner_user_id !== userId) return `${field}_not_found`
  if (!AVATAR_TYPES.has(blob.content_type)) return `${field}_invalid_type`
  if (blob.size > MAX_AVATAR_BYTES) return `${field}_too_large`
  return null
}
