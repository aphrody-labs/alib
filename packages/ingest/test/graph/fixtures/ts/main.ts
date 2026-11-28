import { Circle, makePath, type Shape } from "./util.ts";
import { z } from "zod";

export function run(): number {
  const c = new Circle(2);
  makePath("x");
  return c.area();
}

describe("suite", () => {
  run();
});
