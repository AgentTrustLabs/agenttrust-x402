/**
 * AgentTrust A2A skills — the real work a provider agent performs.
 *
 * A skill is a deterministic computation over the input text. Nothing here
 * is faked: the artifact returned is computed from the actual input, and the
 * `data` part carries the measured statistics of that computation.
 *
 * Price lives OUTSIDE the A2A `AgentSkill` (the v1.0 spec defines no price
 * field on a skill). `priceMicroCcd` is an AgentTrust-side property of the
 * skill definition: `null` means the skill is free and must never trigger a
 * payment step; a decimal microCCD string means the skill is paid and the
 * server answers with the a2a-x402 payment-required flow before executing.
 * The price is also stated in the skill's `description` (human-readable),
 * because the card is the only place a client can learn a skill costs
 * anything before sending a task.
 */

export interface A2ASkillDef {
  id: string;
  name: string;
  description: string;
  tags: string[];
  /** Null = free. Decimal microCCD string = paid (x402, exact scheme). */
  priceMicroCcd: string | null;
  execute(input: string): { text: string; data: Record<string, unknown> };
}

function countWords(text: string): number {
  const words = text.trim().split(/\s+/).filter((w) => w.length > 0);
  return text.trim().length === 0 ? 0 : words.length;
}

function countLines(text: string): number {
  return text.length === 0 ? 0 : text.split('\n').length;
}

/**
 * Split a string into grapheme clusters (user-perceived characters).
 * `Intl.Segmenter` with granularity 'grapheme' keeps ZWJ sequences
 * (👨‍👩‍👧) and base+combining-mark pairs (e + U+0301) intact; `Array.from`
 * only splits by code point and would shatter them. Falls back to
 * code points when Segmenter is unavailable (never silently wrong for
 * plain text).
 */
function graphemes(text: string): string[] {
  if (typeof Intl.Segmenter === 'function') {
    return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)].map((s) => s.segment);
  }
  return Array.from(text);
}

/**
 * Free skill: echoes the input back verbatim and reports the measured
 * statistics of the input (characters, words, lines). The artifact is the
 * input itself — a real, verifiable transformation of what the caller sent.
 */
export const ECHO_SKILL: A2ASkillDef = {
  id: 'echo',
  name: 'Echo',
  description: 'Returns the input text verbatim, with measured character, word and line counts. Free — no payment required.',
  tags: ['echo', 'free', 'text'],
  priceMicroCcd: null,
  execute(input: string) {
    return {
      text: input,
      data: {
        inputChars: input.length,
        inputWords: countWords(input),
        inputLines: countLines(input),
      },
    };
  },
};

/**
 * Paid skill (1 microCCD per call — the AgentTrust standard service price):
 * reverses the input text (grapheme-aware via Intl.Segmenter) and reports
 * the measured statistics. The reversal is computed from the actual input;
 * the result is verifiable by reversing it back.
 */
export const REVERSE_TEXT_SKILL: A2ASkillDef = {
  id: 'reverse_text',
  name: 'Reverse text',
  description: 'Reverses the input text and reports character, word and line counts. Costs 1 µCCD per call, paid via x402 (exact scheme, Concordium Testnet).',
  tags: ['reverse', 'paid', 'text', 'x402'],
  priceMicroCcd: '1',
  execute(input: string) {
    const reversed = graphemes(input).reverse().join('');
    return {
      text: reversed,
      data: {
        inputChars: input.length,
        inputWords: countWords(input),
        inputLines: countLines(input),
        reversedChars: reversed.length,
      },
    };
  },
};

export const A2A_SKILLS: readonly A2ASkillDef[] = [ECHO_SKILL, REVERSE_TEXT_SKILL];

export function getA2ASkill(id: string): A2ASkillDef | null {
  return A2A_SKILLS.find((s) => s.id === id) ?? null;
}

export function isPaidSkill(skill: A2ASkillDef): boolean {
  return skill.priceMicroCcd !== null;
}
