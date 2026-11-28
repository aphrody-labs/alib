//! Audited C ABI (`cdylib`) over `alib_core`.

use std::slice;

use alib_core::{rendezvous_pick, verify_frame, wyhash64};
use libc::size_t;

pub const ALIB_ABI_VERSION: u32 = 1 << 16;

/// # Safety
/// If `len > 0` and `!ptr.is_null()` and `len <= isize::MAX as usize`, `ptr` must point to
/// `len` readable, initialized, immutable bytes for lifetime `'a`.
#[inline]
unsafe fn ffi_slice<'a>(ptr: *const u8, len: size_t) -> Result<&'a [u8], ()> {
    if len == 0 {
        return Ok(&[]);
    }
    if ptr.is_null() || len > isize::MAX as usize {
        return Err(());
    }
    // SAFETY: Non-null, `align_of::<u8>() == 1`, `len <= isize::MAX`, and caller preconditions hold.
    Ok(unsafe { slice::from_raw_parts(ptr, len) })
}

#[unsafe(no_mangle)]
pub extern "C" fn alib_abi_version() -> u32 {
    ALIB_ABI_VERSION
}

/// # Safety
/// Caller must pass a valid readable buffer of `len` bytes when `len > 0`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn alib_wyhash64(ptr: *const u8, len: size_t, seed: u64) -> u64 {
    // SAFETY: Caller preconditions satisfy `ffi_slice`; slice does not escape.
    let bytes = unsafe { ffi_slice(ptr, len) }.unwrap_or(&[]);
    wyhash64(bytes, seed)
}

/// # Safety
/// Caller must pass a valid readable buffer of `len` bytes when `len > 0`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn alib_frame_verify(ptr: *const u8, len: size_t) -> i32 {
    if len == 0 {
        return -1;
    }
    // SAFETY: Caller preconditions satisfy `ffi_slice`; slice does not escape.
    let Ok(bytes) = (unsafe { ffi_slice(ptr, len) }) else {
        return -1;
    };
    match verify_frame(bytes) {
        Ok(_) => 0,
        Err(_) => -2,
    }
}

/// # Safety
/// Caller must pass a valid readable key buffer of `key_len` bytes when `key_len > 0`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn alib_rendezvous_pick(
    key_ptr: *const u8,
    key_len: size_t,
    node_count: u32,
    seed: u64,
) -> u32 {
    // SAFETY: Caller preconditions satisfy `ffi_slice`; slice does not escape.
    let key = unsafe { ffi_slice(key_ptr, key_len) }.unwrap_or(&[]);
    rendezvous_pick(key, node_count, seed)
}
