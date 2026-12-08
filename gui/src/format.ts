/** First letter up, the rest as written: 'frontier' -> 'Frontier', 'rules_judge' -> 'Rules judge'. */
export function sentenceCase(text: string) {
  const spaced = text.replace(/[-_]+/g, ' ').trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : '';
}

export function humanizePlugin(name: string) {
  if (name === 'dnd') return 'D&D showcase';
  const normalized = name.replace(/[-_]+/g, ' ').trim().toLowerCase();
  return normalized ? normalized[0].toUpperCase() + normalized.slice(1) : '';
}
