//! stw-enthea-8b · WASM kernel (integer-only, zero float, no_std)
//!
//! Built by build.mjs:
//!   rustc --target wasm32-unknown-unknown -O -C opt-level=z -C lto=fat \
//!         -C panic=abort --crate-type=cdylib wasm/kernel.rs -o /tmp/k.wasm
//!   wasm-opt -Oz --strip-debug /tmp/k.wasm -o wasm/kernel.wasm
//!
//! Every exported value is exact integer / rational arithmetic — the same
//! p/q contract the rest of the constellation runs on.

#![no_std]

#[panic_handler]
fn _panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// Stein's binary GCD — O(bits) shifts and subtracts, no division.
#[no_mangle]
pub extern "C" fn gcd_u32(mut a: u32, mut b: u32) -> u32 {
    if a == 0 {
        return b;
    }
    if b == 0 {
        return a;
    }
    let shift = (a | b).trailing_zeros();
    a >>= a.trailing_zeros();
    loop {
        b >>= b.trailing_zeros();
        if a > b {
            core::mem::swap(&mut a, &mut b);
        }
        b -= a;
        if b == 0 {
            break;
        }
    }
    a << shift
}

/// Exact rational comparison: an/ad vs bn/bd by 64-bit cross-multiply.
/// Returns -1 / 0 / +1. Never rounds.
#[no_mangle]
pub extern "C" fn pq_cmp(an: u32, ad: u32, bn: u32, bd: u32) -> i32 {
    let l = (an as u64) * (bd as u64);
    let r = (bn as u64) * (ad as u64);
    if l < r {
        -1
    } else if l > r {
        1
    } else {
        0
    }
}

/// Reduce an/… is left to the caller; this is the packed SPQT base-243 seal:
/// five trits {−1,0,+1} → one byte 0..242 (3^5 = 243 ≤ 256).
#[no_mangle]
pub extern "C" fn spqt5(a: i32, b: i32, c: i32, d: i32, e: i32) -> u32 {
    let digit = |t: i32| (t + 1) as u32;
    digit(a) + 3 * digit(b) + 9 * digit(c) + 27 * digit(d) + 81 * digit(e)
}

/// Phase accumulator for a 432 Hz (or any) integer tone, in 2^32 units per
/// cycle. ((t·hz) mod rate)·2^32 / rate — no float, no drift over time.
#[no_mangle]
pub extern "C" fn wave_phase(t: u32, hz: u32, rate: u32) -> u32 {
    if rate == 0 {
        return 0;
    }
    let r = rate as u64;
    let acc = ((t as u64) * (hz as u64)) % r;
    ((acc << 32) / r) as u32
}

/// Kleene NAND over {−1, +1}: the constitutional gate of the substrate.
#[no_mangle]
pub extern "C" fn ternary_nand(a: i32, b: i32) -> i32 {
    if a == 1 && b == 1 {
        -1
    } else {
        1
    }
}
