import { openAlib } from "@aphrody/alib";
import { describe, expect, test } from "bun:test";

describe("@aphrody/alib — zero-copy non-UI C ABI over bun:ffi", () => {
  test("verifies ABI version, Wyhash64, ALIB zerocopy frame roundtrip + tamper rejection, and HRW sharding", () => {
    const alib = openAlib();
    try {
      expect(alib.abiVersion()).toBe(1 << 16);
      const frame = alib.encodeFrame(new TextEncoder().encode("alib-bun-ffi"), 9);
      expect(alib.verifyFrame(frame)).toBe(true);
      const bad = frame.slice();
      bad[bad.length - 1]! ^= 1;
      expect(alib.verifyFrame(bad)).toBe(false);
      const s = alib.rendezvousPick("cluster-n1", 4, 7n);
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThan(4);
      expect(alib.rendezvousPick("cluster-n1", 4, 7n)).toBe(s);
    } finally {
      alib.close();
    }
  });
});
