import type { A } from './a.js';
import type { B } from './b.js';

export function useEither(x: A | B): number {
  return x.m();
}
