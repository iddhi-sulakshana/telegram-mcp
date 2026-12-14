import { describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { askSecret, type PromptIO } from '../src/shared/prompt'

/** A terminal: input that can go raw, output that records what was printed. */
function terminal(isTTY = true) {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (on: boolean) => void }
  const raw: boolean[] = []
  if (isTTY) {
    input.isTTY = true
    input.setRawMode = (on: boolean) => {
      raw.push(on)
    }
  }
  let printed = ''
  const io: PromptIO = { input, output: { write: (s: string) => ((printed += s), true) } }
  return { io, input, raw, printed: () => printed }
}

describe('askSecret', () => {
  test('reads the password without printing it, with the terminal raw while typing', async () => {
    const t = terminal()
    const answer = askSecret('Password: ', t.io)
    t.input.write('hunter2\r')
    expect(await answer).toBe('hunter2')
    expect(t.printed()).toBe('Password: \n')
    expect(t.raw).toEqual([true, false])
  })

  test('Backspace deletes, keys arrive in any chunks, arrow keys are ignored', async () => {
    const t = terminal()
    const answer = askSecret('Password: ', t.io)
    t.input.write('abx')
    t.input.write('\u007f')
    t.input.write('\u001b[D')
    t.input.write('c pä\r')
    expect(await answer).toBe('abc pä')
    expect(t.printed()).toBe('Password: \n')
  })

  test('Ctrl-C cancels and gives the terminal back', async () => {
    const t = terminal()
    const answer = askSecret('Password: ', t.io)
    t.input.write('sec\u0003')
    await expect(answer).rejects.toThrow('Cancelled')
    expect(t.raw).toEqual([true, false])
    expect(t.printed()).not.toContain('sec')
  })

  test('an escape key split across chunks, or with keys after it in its chunk, is skipped alone', async () => {
    const t = terminal()
    const answer = askSecret('Password: ', t.io)
    t.input.write('ab')
    t.input.write('\u001b')
    t.input.write('[D')
    t.input.write('c\u001b[1;5Cd\u001bOAe\r')
    expect(await answer).toBe('abcde')
  })

  test('input that ends without Enter gives what was typed', async () => {
    const t = terminal(false)
    const answer = askSecret('Password: ', t.io)
    t.input.end('piped secret')
    expect(await answer).toBe('piped secret')
  })

  test('input that ends empty, or has already ended, cancels instead of hanging', async () => {
    const t = terminal(false)
    const first = askSecret('Password: ', t.io)
    t.input.end()
    await expect(first).rejects.toThrow('Input ended')
    // mtcute asks again after a wrong password: that must not wait forever either.
    await expect(askSecret('Password: ', t.io)).rejects.toThrow('Input ended')
  })

  test('piped input (no terminal) reads one line', async () => {
    const t = terminal(false)
    const answer = askSecret('Password: ', t.io)
    t.input.write('piped secret\n')
    expect(await answer).toBe('piped secret')
    expect(t.printed()).toBe('Password: \n')
  })
})
