export function validPeopleChatLocalId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 128
}

export function peopleChatSendKey(deviceId, localId) {
  return localId == null ? null : `client:${deviceId}:${localId}`
}
