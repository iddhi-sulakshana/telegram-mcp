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
