const BLOCKED_TERMS = [
  'hijo de puta',
  'hijos de puta',
  'mierda',
  'joder',
  'jodido',
  'jodida',
  'jodidos',
  'jodidas',
  'puta',
  'putas',
  'puto',
  'putos',
  'cabrón',
  'cabrona',
  'cabrones',
  'cabronas',
  'coño',
  'cojones',
  'pene',
  'polla',
  'vagina',
  'sexual',
  'sexuales',
  'sexo',
  'sexos',
  'pornografia',
  'pornografico',
  'pornografica',
  'porno',
  'desnudo',
  'desnuda',
  'nudez',
  'orgasmo',
  'follar',
  'mamada',
  'fuck',
  'fucking',
  'shit',
  'bitch',
  'asshole',
  'dick',
  'cock',
  'pussy',
  'porn',
  'sexual',
  'nude',
  'naked',
  'orgasm',
] as const;

function normalize(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ');
}

/** Bloquea términos groseros o de contenido sexual en texto visible al público. */
export function containsInappropriateText(value: string | null | undefined): boolean {
  if (!value) return false;
  const words = new Set(normalize(value).split(' ').filter(Boolean));
  return BLOCKED_TERMS.some((term) => {
    const normalizedTerm = normalize(term);
    if (!normalizedTerm.includes(' ')) return words.has(normalizedTerm);
    return normalize(value).includes(normalizedTerm);
  });
}
