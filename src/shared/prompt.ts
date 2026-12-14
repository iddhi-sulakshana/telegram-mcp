import { createInterface } from 'node:readline/promises'

export interface PromptIO {
  input: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (on: boolean) => unknown; readableEnded?: boolean }
  output: NodeJS.WritableStream | { write(s: string): unknown }
}

const stdio: PromptIO = { input: process.stdin, output: process.stdout }

/**
 * Asks one question in the terminal. The readline is closed again right after: one left open
 * keeps echoing every key, even into a prompt that hides what you type.
 */
export async function ask(question: string, io: PromptIO = stdio): Promise<string> {
  const rl = createInterface({ input: io.input, output: io.output as NodeJS.WritableStream })
  try {
    return await rl.question(question)
  } finally {
    rl.close()
  }
}

/**
 * Asks for a password without showing it: the terminal goes raw (no echo) until Enter, and
 * nothing typed is printed. Backspace deletes, arrow and other escape keys are ignored, and
 * Ctrl-C (which raw mode turns into a plain key) cancels. Input that ends gives what was typed,
 * or cancels when that was nothing.
 */
export function askSecret(question: string, io: PromptIO = stdio): Promise<string> {
  const { input, output } = io
  output.write(question)
  return new Promise((resolve, reject) => {
    // Nothing more can come (mtcute asks again after a wrong password): don't wait forever.
    if (input.readableEnded) {
      output.write('\n')
      reject(new Error('Input ended.'))
      return
    }
    const raw = input.isTTY === true && typeof input.setRawMode === 'function'
    if (raw) input.setRawMode!(true)
    input.setEncoding('utf8')
    let value = ''
    // An arrow, Home, an F-key… is an escape sequence, which can span chunks: none, just after
    // ESC, or inside a CSI ("ESC [") or SS3 ("ESC O") sequence until its final byte.
    let esc: 'none' | 'start' | 'body' = 'none'
    const finish = (err?: Error) => {
      input.removeListener('data', onData)
      input.removeListener('end', onEnd)
      if (raw) input.setRawMode!(false)
      input.pause()
      output.write('\n')
      if (err) reject(err)
      else resolve(value)
    }
    const onEnd = () => finish(value ? undefined : new Error('Input ended.'))
    const onData = (chunk: string | Buffer) => {
      for (const ch of String(chunk)) {
        if (esc === 'start') {
          esc = ch === '[' || ch === 'O' ? 'body' : 'none'
          continue
        }
        if (esc === 'body') {
          if (ch >= '@' && ch <= '~') esc = 'none'
          continue
        }
        if (ch === '\u001b') esc = 'start'
        else if (ch === '\r' || ch === '\n' || ch === '\u0004') return finish()
        else if (ch === '\u0003') return finish(new Error('Cancelled.'))
        else if (ch === '\u007f' || ch === '\b') value = [...value].slice(0, -1).join('')
        else if (ch >= ' ') value += ch
      }
    }
    input.on('data', onData)
    input.on('end', onEnd)
    input.resume()
  })
}
