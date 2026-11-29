import { describe, expect, it } from 'vitest';
import { containsInappropriateText } from '../../src/shared/text';

describe('validación de texto público', () => {
  it('rechaza groserías y términos sexuales con acentos y variantes', () => {
    expect(containsInappropriateText('Salón La Mierda')).toBe(true);
    expect(containsInappropriateText('servicios de SEXO')).toBe(true);
    expect(containsInappropriateText('peluquería cabrón')).toBe(true);
    expect(containsInappropriateText('tienda porno')).toBe(true);
  });

  it('permite texto normal de negocios', () => {
    expect(containsInappropriateText('Salón Aurora')).toBe(false);
    expect(containsInappropriateText('Café de especialidad')).toBe(false);
    expect(containsInappropriateText('Servicios de belleza y bienestar')).toBe(false);
  });
});
