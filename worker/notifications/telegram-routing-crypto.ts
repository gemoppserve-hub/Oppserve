const encoder = new TextEncoder()

export interface TelegramRoutingKeys {
  encryptionKeyVersion: string
  lookupKeyVersion: string
  encryption: CryptoKey
  lookup: CryptoKey
}

export interface ProtectedTelegramChatId {
  ciphertext: string
  iv: string
  encryptionKeyVersion: string
  lookupKeyVersion: string
  lookupDigest: string
}

export interface StoredTelegramChatId {
  subscriptionId: string
  ciphertext: string
  iv: string
  encryptionKeyVersion: string
}

function decodeBase64(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error('invalid_key_material')
  const binary = atob(value)
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
  if (bytes.byteLength !== 32) throw new Error('invalid_key_material')
  return bytes
}

function encodeBase64(value: Uint8Array): string {
  let binary = ''
  for (const byte of value) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function decodeCiphertext(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error('invalid_ciphertext')
  return Uint8Array.from(atob(value), character => character.charCodeAt(0))
}

function decodeIv(value: string): Uint8Array {
  const iv = decodeCiphertext(value)
  if (iv.byteLength !== 12) throw new Error('invalid_ciphertext')
  return iv
}

function validateChatId(chatId: string): void {
  // Positive IDs represent private user chats; negative group/channel IDs are not accepted.
  if (!/^[1-9]\d{0,19}$/.test(chatId)) throw new Error('invalid_telegram_chat_id')
}

function validateKeyVersion(keyVersion: string): void {
  if (!/^v[1-9]\d{0,2}$/.test(keyVersion)) throw new Error('invalid_key_version')
}

function validateSubscriptionId(subscriptionId: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(subscriptionId)) {
    throw new Error('invalid_subscription_id')
  }
}

function associatedData(subscriptionId: string, keyVersion: string): Uint8Array {
  validateSubscriptionId(subscriptionId)
  validateKeyVersion(keyVersion)
  return encoder.encode(`gem-oppserve:telegram-routing:${subscriptionId}:${keyVersion}`)
}

export async function importTelegramRoutingKeys(
  encryptionKeyVersion: string,
  lookupKeyVersion: string,
  encryptionKeyBase64: string,
  lookupKeyBase64: string,
): Promise<TelegramRoutingKeys> {
  validateKeyVersion(encryptionKeyVersion)
  validateKeyVersion(lookupKeyVersion)
  const [encryption, lookup] = await Promise.all([
    crypto.subtle.importKey('raw', decodeBase64(encryptionKeyBase64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
    crypto.subtle.importKey('raw', decodeBase64(lookupKeyBase64), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
  ])
  return { encryptionKeyVersion, lookupKeyVersion, encryption, lookup }
}

export async function telegramChatLookupDigest(chatId: string, lookupKeyVersion: string, lookupKey: CryptoKey): Promise<string> {
  validateChatId(chatId)
  validateKeyVersion(lookupKeyVersion)
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', lookupKey, encoder.encode(`gem-oppserve:telegram-lookup:${lookupKeyVersion}:${chatId}`)))
  return [...signature].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function protectTelegramChatId(
  chatId: string,
  subscriptionId: string,
  keys: TelegramRoutingKeys,
): Promise<ProtectedTelegramChatId> {
  validateChatId(chatId)
  validateKeyVersion(keys.encryptionKeyVersion)
  validateKeyVersion(keys.lookupKeyVersion)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: associatedData(subscriptionId, keys.encryptionKeyVersion), tagLength: 128 },
    keys.encryption,
    encoder.encode(chatId),
  )
  return {
    ciphertext: encodeBase64(new Uint8Array(encrypted)),
    iv: encodeBase64(iv),
    encryptionKeyVersion: keys.encryptionKeyVersion,
    lookupKeyVersion: keys.lookupKeyVersion,
    lookupDigest: await telegramChatLookupDigest(chatId, keys.lookupKeyVersion, keys.lookup),
  }
}

export async function revealTelegramChatId(record: StoredTelegramChatId, encryptionKey: CryptoKey): Promise<string> {
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: decodeIv(record.iv), additionalData: associatedData(record.subscriptionId, record.encryptionKeyVersion), tagLength: 128 },
      encryptionKey,
      decodeCiphertext(record.ciphertext),
    )
    const chatId = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(plaintext)
    validateChatId(chatId)
    return chatId
  } catch {
    throw new Error('telegram_routing_decryption_failed')
  }
}
