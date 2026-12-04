import { describe, expect, test } from 'bun:test'
import { historyParams, topicHistoryParams } from '../src/daemon/telegram'

// telegram_read_messages pages back with beforeId. Telegram starts a page at offset_id and only then
// applies max_id, so a page asked for with max_id alone starts at the newest message: before the
// fix, beforeId could never reach past the newest `limit` messages of a chat.
describe('history pages', () => {
  test('the newest page has no offset', () => {
    expect(historyParams({ limit: 30 })).toEqual({ limit: 30 })
    expect(topicHistoryParams(-100123, { limit: 30, topicId: 42 })).toEqual({ chatId: -100123, threadId: 42, query: '', limit: 30 })
  })

  test('a page before a message starts at that message, not at the newest', () => {
    const page = historyParams({ limit: 100, beforeId: 636425 })
    expect(page).toEqual({ limit: 100, offset: { id: 636425, date: 0 } })
    expect(page).not.toHaveProperty('maxId')
  })

  test('so does a page of a forum topic', () => {
    const page = topicHistoryParams(-100123, { limit: 50, beforeId: 9000, topicId: 42 })
    expect(page).toEqual({ chatId: -100123, threadId: 42, query: '', limit: 50, offset: 9000 })
    expect(page).not.toHaveProperty('maxId')
  })
})
