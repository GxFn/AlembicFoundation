export interface Shape {
  area(): number;
}

export class Circle implements Shape {
  constructor(private readonly r: number) {}
  area(): number {
    return Math.PI * this.r * this.r;
  }
}

export class Square implements Shape {
  constructor(private readonly side: number) {}
  area(): number {
    return this.side * this.side;
  }
}

export function total(shapes: Shape[]): number;
export function total(shapes: Shape[], scale: number): number;
export function total(shapes: Shape[], scale = 1): number {
  let sum = 0;
  for (const s of shapes) {
    sum += s.area() * scale;
  }
  return sum;
}

export const api = {
  run(): string {
    return 'run';
  },
};

export namespace Util {
  export function twice(n: number): number {
    return n * 2;
  }
}
