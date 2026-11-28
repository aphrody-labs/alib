//! Pure-Rust `#![forbid(unsafe_code)]` non-UI zero-copy foundation (`google/zerocopy 0.8`).

#![forbid(unsafe_code)]

use thiserror::Error;
use zerocopy::little_endian::{U16 as U16Le, U32 as U32Le, U64 as U64Le};
use zerocopy::{FromBytes, Immutable, IntoBytes, KnownLayout, Unaligned};

pub const FRAME_MAGIC: [u8; 4] = *b"ALIB";
pub const FRAME_VERSION: u16 = 1;
pub const MAX_FRAME_BYTES: u32 = 16 * 1024 * 1024;

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, FromBytes, IntoBytes, Immutable, KnownLayout, Unaligned,
)]
#[repr(C)]
pub struct AlibFrameHeader {
    pub magic: [u8; 4],
    pub version: U16Le,
    pub flags: U16Le,
    pub payload_len: U32Le,
    pub reserved: U32Le,
    pub checksum: U64Le,
}

const _: () = assert!(size_of::<AlibFrameHeader>() == 24 && align_of::<AlibFrameHeader>() == 1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum AlibError {
    #[error("truncated frame header")]
    TruncatedHeader,
    #[error("invalid ALIB frame magic")]
    InvalidMagic,
    #[error("unsupported frame version {0}")]
    UnsupportedVersion(u16),
    #[error("payload exceeds MAX_FRAME_BYTES")]
    PayloadTooLarge,
    #[error("payload length mismatch")]
    LengthMismatch,
    #[error("wyhash64 checksum mismatch")]
    ChecksumMismatch,
}

#[inline]
#[must_use]
pub fn wyhash64(data: &[u8], seed: u64) -> u64 {
    const P0: u64 = 0xa076_1d64_78bd_642f;
    const P1: u64 = 0xe703_7ed1_a0b4_28db;
    const P2: u64 = 0x8ebc_6af0_9c88_c6e3;
    const P3: u64 = 0x5899_65cc_7537_4cc3;
    #[inline]
    fn mum(a: u64, b: u64) -> u64 {
        let r = u128::from(a).wrapping_mul(u128::from(b));
        (r as u64) ^ ((r >> 64) as u64)
    }
    let mut s = seed ^ P0;
    let (chunks, rem) = data.as_chunks::<8>();
    for chunk in chunks {
        s = mum(s ^ u64::from_le_bytes(*chunk), P1);
    }
    if !rem.is_empty() {
        let mut tail = [0u8; 8];
        tail[..rem.len()].copy_from_slice(rem);
        s = mum(s ^ u64::from_le_bytes(tail), P2);
    }
    mum(s ^ (data.len() as u64), P3)
}

#[must_use]
pub fn encode_frame(payload: &[u8], flags: u16) -> Vec<u8> {
    let hdr = AlibFrameHeader {
        magic: FRAME_MAGIC,
        version: U16Le::new(FRAME_VERSION),
        flags: U16Le::new(flags),
        payload_len: U32Le::new(u32::try_from(payload.len()).unwrap_or(u32::MAX)),
        reserved: U32Le::new(0),
        checksum: U64Le::new(wyhash64(payload, u64::from(flags))),
    };
    let mut out = Vec::with_capacity(24 + payload.len());
    out.extend_from_slice(hdr.as_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn verify_frame(bytes: &[u8]) -> Result<(&AlibFrameHeader, &[u8]), AlibError> {
    let (hdr, rest) =
        AlibFrameHeader::ref_from_prefix(bytes).map_err(|_| AlibError::TruncatedHeader)?;
    if hdr.magic != FRAME_MAGIC {
        return Err(AlibError::InvalidMagic);
    }
    let version = hdr.version.get();
    if version != FRAME_VERSION {
        return Err(AlibError::UnsupportedVersion(version));
    }
    let len = hdr.payload_len.get();
    if len > MAX_FRAME_BYTES {
        return Err(AlibError::PayloadTooLarge);
    }
    if rest.len() != len as usize {
        return Err(AlibError::LengthMismatch);
    }
    let expected = wyhash64(rest, u64::from(hdr.flags.get()));
    if hdr.checksum.get() != expected {
        return Err(AlibError::ChecksumMismatch);
    }
    Ok((hdr, rest))
}

/// Deterministic Highest-Random-Weight (Rendezvous) shard index in `0..node_count`.
#[must_use]
pub fn rendezvous_pick(key: &[u8], node_count: u32, seed: u64) -> u32 {
    if node_count <= 1 {
        return 0;
    }
    let mut best_idx = 0u32;
    let mut best_score = 0u64;
    for idx in 0..node_count {
        let score = wyhash64(
            key,
            seed.wrapping_add(u64::from(idx).wrapping_mul(0x9e37_79b9_7f4a_7c15)),
        );
        if idx == 0 || score > best_score {
            best_score = score;
            best_idx = idx;
        }
    }
    best_idx
}

/// Generational typed slot handle (`u32` index + `u32` generation, 8 bytes, zero `Box<dyn>`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct SlotId {
    pub index: u32,
    pub generation: u32,
}

#[derive(Debug, Clone)]
pub struct Arena<T> {
    slots: Vec<(u32, Option<T>)>,
    free: Vec<u32>,
}

impl<T> Default for Arena<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> Arena<T> {
    #[must_use]
    pub const fn new() -> Self {
        Self {
            slots: Vec::new(),
            free: Vec::new(),
        }
    }

    pub fn insert(&mut self, value: T) -> SlotId {
        if let Some(index) = self.free.pop() {
            let entry = &mut self.slots[index as usize];
            entry.1 = Some(value);
            SlotId {
                index,
                generation: entry.0,
            }
        } else {
            let index = u32::try_from(self.slots.len()).unwrap_or(u32::MAX);
            self.slots.push((1, Some(value)));
            SlotId {
                index,
                generation: 1,
            }
        }
    }

    #[must_use]
    pub fn get(&self, id: SlotId) -> Option<&T> {
        let (slot_gen, val) = self.slots.get(id.index as usize)?;
        if *slot_gen == id.generation {
            val.as_ref()
        } else {
            None
        }
    }

    pub fn remove(&mut self, id: SlotId) -> Option<T> {
        let entry = self.slots.get_mut(id.index as usize)?;
        if entry.0 != id.generation {
            return None;
        }
        let prev = entry.1.take()?;
        entry.0 = entry.0.wrapping_add(1).max(1);
        self.free.push(id.index);
        Some(prev)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_arena_and_rendezvous_invariants_hold() {
        let mut frame = encode_frame(b"alib-zero-copy", 7);
        let (_, payload) = verify_frame(&frame).expect("valid frame");
        assert_eq!(payload, b"alib-zero-copy");
        let last = frame.len() - 1;
        frame[last] ^= 1;
        assert_eq!(verify_frame(&frame), Err(AlibError::ChecksumMismatch));

        let mut arena = Arena::new();
        let s1 = arena.insert("first");
        assert_eq!(arena.get(s1), Some(&"first"));
        assert_eq!(arena.remove(s1), Some("first"));
        let s2 = arena.insert("second");
        assert_eq!(s2.index, s1.index);
        assert_eq!(arena.get(s1), None);
        assert_eq!(arena.get(s2), Some(&"second"));

        let shard = rendezvous_pick(b"node-key", 8, 42);
        assert!(shard < 8);
        assert_eq!(rendezvous_pick(b"node-key", 8, 42), shard);
    }
}
