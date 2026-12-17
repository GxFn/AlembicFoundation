export interface B {
  m(): number;
}

export function useB(y: B): number {
  return y.m();
}
