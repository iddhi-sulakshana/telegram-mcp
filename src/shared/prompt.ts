import { createInterface } from 'node:readline/promises'

export interface PromptIO {
  input: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (on: boolean) => unknown }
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
 * Ctrl-C (which raw mode turns into a plain key) cancels.
 */
export function askSecret(question: string, io: PromptIO = stdio): Promise<string> {
  const { input, output } = io
  output.write(question)
  return new Promise((resolve, reject) => {
    const raw = input.isTTY === true && typeof input.setRawMode === 'function'
    if (raw) input.setRawMode!(true)
    input.setEncoding('utf8')
    let value = ''
    const finish = (err?: Error) => {
      input.removeListener('data', onData)
      if (raw) input.setRawMode!(false)
      input.pause()
      output.write('\n')
      if (err) reject(err)
      else resolve(value)
    }
    const onData = (chunk: string | Buffer) => {
      const s = String(chunk)
      // An arrow, Home, F-key… arrives as one escape sequence.
      if (s.startsWith('\u001b')) return
      for (const ch of s) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return finish()
        if (ch === '\u0003') return finish(new Error('Cancelled.'))
        if (ch === '\u007f' || ch === '\b') value = [...value].slice(0, -1).join('')
        else if (ch >= ' ') value += ch
      }
    }
    input.on('data', onData)
    input.resume()
  })
}
