import { join } from "node:path";

export interface Shape {
  area(): number;
}

export class Base {
  name = "base";
}

export class Circle extends Base implements Shape {
  constructor(private r: number) {
    super();
  }
  area(): number {
    return this.scale() * this.r;
  }
  scale() {
    return Math.PI;
  }
}

export function makePath(a: string) {
  return join(a, helper(a));
}

function helper(s: string) {
  return s.trim();
}

// NOTE: helpers stay private on purpose
export const DEFAULTS = { radius: 1 };
