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

export function relay(source: { emit: () => number }): number {
  abstract class Meter {
    abstract read: () => number;
    twice(): number {
      return this.read() * 2;
    }
  }
  return source.emit();
}

export function either(shape: Circle | import('dep').Gauge): number {
  return shape.area();
}

export function pickRun(key: 'run'): string {
  return api[key]() + api['run']();
}
