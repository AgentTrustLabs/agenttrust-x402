/**
 * Terminal prompts for operator secrets (recovery phrases, vault
 * passphrases) and operator input (confirmations, pasted signatures).
 *
 * The hidden prompt reads from the terminal in raw mode and never echoes
 * the characters. It refuses non-terminal stdin: piped input must never
 * smuggle a secret in. Nothing here logs the input, and callers must
 * wipe the buffers they derive from it when done.
 */

import { createInterface } from 'node:readline';

/**
 * Read one line from the operator's terminal without echoing it.
 * Returns null when stdin is not a terminal or when the operator aborts
 * with Ctrl-C. Bytes are accumulated raw and decoded as UTF-8 on
 * submit, so a backspace removes one byte.
 */
export function promptHidden(question: string): Promise<string | null> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      resolve(null);
      return;
    }
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    const bytes: number[] = [];
    const done = (value: string | null): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stdout.write('\n');
      resolve(value);
    };
    const onData = (chunk: Buffer): void => {
      for (const byte of chunk) {
        if (byte === 0x03) { // Ctrl-C: abort, no input
          done(null);
          return;
        }
        if (byte === 0x0d || byte === 0x0a) { // Enter: submit
          done(Buffer.from(bytes).toString('utf8'));
          return;
        }
        if (byte === 0x7f || byte === 0x08) { // Backspace / Delete
          bytes.pop();
          continue;
        }
        if (byte < 0x20) continue; // other control bytes are not input
        bytes.push(byte);
      }
    };
    stdin.on('data', onData);
  });
}

/**
 * Read one visible line from the operator (confirmations, pasted
 * signatures — never a secret). Returns null when stdin is not a
 * terminal or the operator aborts with Ctrl-C / EOF.
 */
export function promptLine(question: string): Promise<string | null> {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      resolve(null);
      return;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
    rl.on('close', () => resolve(null));
  });
}
