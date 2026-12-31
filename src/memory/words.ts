/** The lower-cased runs of letters and digits. Accents and vowel signs stay with their letter. */
export function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []);
}
