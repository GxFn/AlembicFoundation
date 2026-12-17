import type { Shape } from '../shapes.js';
import { Base, Comp, dec, factory, tag } from './parts.js';

export * as shapes from '../shapes.js';
export { total } from '../shapes.js';

export async function roles(s: Shape): Promise<unknown[]> {
  const lazy: typeof import('./parts.js') = await import('./parts.js');
  const low = <div />;
  const el = <Comp />;
  return [s, lazy, tag`x`, low, el, new Base()];
}

@dec
@factory()
export class Decorated {}
