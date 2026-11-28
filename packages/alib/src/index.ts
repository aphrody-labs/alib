import { dlopen, FFIType, ptr, suffix } from "bun:ffi";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const FRAME_MAGIC = new Uint8Array([0x41, 0x4c, 0x49, 0x42]); // "ALIB"

export function resolveAlibPath(explicitPath?: string): string {
  if (explicitPath) return explicitPath;
  if (Bun.env.ALIB_ABI_LIB) return Bun.env.ALIB_ABI_LIB;
  const libName = process.platform === "win32" ? `alib_abi.${suffix}` : `libalib_abi.${suffix}`;
  const repoRoot = resolve(import.meta.dir, "..", "..", "..");
  for (const profile of ["debug", "release", "dist"]) {
    const p = resolve(repoRoot, "target", profile, libName);
    if (existsSync(p)) return p;
  }
  throw new Error(`alib_abi not found (${libName}); run 'cargo build -p alib_abi'.`);
}

export function openAlib(explicitPath?: string) {
  const libraryPath = resolveAlibPath(explicitPath);
  const lib = dlopen(libraryPath, {
    alib_abi_version: { args: [], returns: FFIType.u32 },
    alib_wyhash64: { args: [FFIType.ptr, FFIType.u64, FFIType.u64], returns: FFIType.u64 },
    alib_frame_verify: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    alib_rendezvous_pick: { args: [FFIType.ptr, FFIType.u64, FFIType.u32, FFIType.u64], returns: FFIType.u32 },
  });

  const wyhash64 = (data: Uint8Array, seed = 0n): bigint =>
    BigInt(lib.symbols.alib_wyhash64(data.byteLength > 0 ? ptr(data) : null, BigInt(data.byteLength), seed));

  return {
    libraryPath,
    abiVersion: () => lib.symbols.alib_abi_version(),
    wyhash64,
    encodeFrame: (payload: Uint8Array, flags = 0): Uint8Array => {
      const out = new Uint8Array(24 + payload.byteLength);
      const view = new DataView(out.buffer);
      out.set(FRAME_MAGIC, 0);
      view.setUint16(4, 1, true);
      view.setUint16(6, flags & 0xffff, true);
      view.setUint32(8, payload.byteLength, true);
      view.setUint32(12, 0, true);
      view.setBigUint64(16, wyhash64(payload, BigInt(flags & 0xffff)), true);
      out.set(payload, 24);
      return out;
    },
    verifyFrame: (frame: Uint8Array): boolean =>
      frame.byteLength > 0 && lib.symbols.alib_frame_verify(ptr(frame), BigInt(frame.byteLength)) === 0,
    rendezvousPick: (key: Uint8Array | string, nodeCount: number, seed = 0n): number => {
      const bytes = typeof key === "string" ? new TextEncoder().encode(key) : key;
      return lib.symbols.alib_rendezvous_pick(
        bytes.byteLength > 0 ? ptr(bytes) : null,
        BigInt(bytes.byteLength),
        nodeCount >>> 0,
        seed,
      );
    },
    close: () => lib.close(),
  };
}
