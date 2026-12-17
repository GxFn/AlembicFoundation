import { helper } from 'dep';
import { pick } from '@lib/util.js';
import { Circle, type Shape, Square, api, total } from './shapes.js';

export class Labeled extends Circle {}

export function main(flag: boolean, input: any): number {
  const shape = flag ? new Circle(1) : new Square(2);
  shape.area();
  input.anything();
  helper();
  missing();
  function local(): number {
    return 1;
  }
  local();
  api.run();
  pick();
  /* 😀 */ total([shape]);
  return total([] as Shape[], 2);
}
