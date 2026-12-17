import * as shapes from './shapes.js';

export async function modules(): Promise<number> {
  const lazy = await import('./main.js');
  const table = new Map<string, typeof import('./lib-a/util.js')>();
  const circle = new shapes.Circle(1);
  return shapes.total([circle]) + lazy.main(true, 0) + (table.get('u')?.pick().length ?? 0);
}
