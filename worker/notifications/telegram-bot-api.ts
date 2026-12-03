const maxMessageLength = 4096
const maxResponseBytes = 16_384
const requestTimeoutMs = 10_000

type TelegramApiReply = {
  ok?: unknown
  result?: { message_id?: unknown }
  error_code?: unknown
  parameters?: { retry_after?: unknown }
}

export type TelegramDeliveryResult =
  | { ok: true; messageId: number }
  | {
      ok: false
      code: 'invalid_request' | 'rate_limited' | 'recipient_unreachable' | 'provider_error' | 'provider_unavailable'
        | 'outcome_uncertain'
      retryable: boolean
      retryAfterSeconds?: number
    }

export interface TelegramBotApi {
  sendText(chatId: string, text: string): Promise<TelegramDeliveryResult>
}

function isSafeBotToken(token: string): boolean {
  return token.length >= 10 && token.length <= 256 && token.includes(':') && /^[A-Za-z0-9:_-]+$/.test(token)
}

function isPrivateChatId(chatId: string): boolean {
  return /^[1-9]\d{0,19}$/.test(chatId)
}

async function readBoundedBody(response: Response): Promise<string> {
  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxResponseBytes) throw new Error('provider_response_too_large')
  if (!response.body) return ''

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    size += value.byteLength
    if (size > maxResponseBytes) {
      await reader.cancel()
      throw new Error('provider_response_too_large')
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
}

function parseReply(body: string): TelegramApiReply | null {
  try {
    const value: unknown = JSON.parse(body)
    return value && typeof value === 'object' ? value as TelegramApiReply : null
  } catch {
    return null
  }
}

function boundedRetryAfter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, 86_400)
    : undefined
}

function failureFor(status: number, retryAfterSeconds?: number): TelegramDeliveryResult {
  if (status === 429) return { ok: false, code: 'rate_limited', retryable: true, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) }
  if (status === 403) return { ok: false, code: 'recipient_unreachable', retryable: false }
  if (status === 401) return { ok: false, code: 'provider_error', retryable: false }
  if (status >= 500) return { ok: false, code: 'provider_unavailable', retryable: true }
  return { ok: false, code: 'provider_error', retryable: false }
}

export function createTelegramBotApi(botToken: string, fetcher: typeof fetch = fetch): TelegramBotApi {
  if (!isSafeBotToken(botToken)) throw new Error('telegram_configuration_invalid')
  const endpoint = `https://api.telegram.org/bot${botToken}/sendMessage`

  return {
    async sendText(chatId, text) {
      if (!isPrivateChatId(chatId) || typeof text !== 'string' || text.trim().length === 0 || text.length > maxMessageLength) {
        return { ok: false, code: 'invalid_request', retryable: false }
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), requestTimeoutMs)
      try {
        const response = await fetcher(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text }),
          signal: controller.signal,
        })
        const reply = parseReply(await readBoundedBody(response))
        if (!response.ok || reply?.ok !== true) {
          const status = typeof reply?.error_code === 'number' && Number.isSafeInteger(reply.error_code)
            ? reply.error_code
            : response.status
          return failureFor(status, boundedRetryAfter(reply?.parameters?.retry_after))
        }
        const messageId = reply.result?.message_id
        return typeof messageId === 'number' && Number.isSafeInteger(messageId) && messageId > 0
          ? { ok: true, messageId }
          : { ok: false, code: 'outcome_uncertain', retryable: false }
      } catch {
        // The request may have reached Telegram before a timeout or connection
        // failure. Callers must not blindly retry this ambiguous outcome.
        return { ok: false, code: 'outcome_uncertain', retryable: false }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
