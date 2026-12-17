export function tag(strings: TemplateStringsArray): string {
  return strings.join('');
}

export function dec<T>(value: T, _context: ClassDecoratorContext): T {
  return value;
}

export function factory() {
  return dec;
}

export function Comp(): unknown {
  return null;
}

export class Base {
  declare id: string;
  name = '';
}
