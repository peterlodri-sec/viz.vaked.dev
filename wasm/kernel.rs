//! stw-enthea-8b · WASM kernel (integer-only, zero float, no_std)
//!
//! Built by build.mjs:
//!   rustc --target wasm32-unknown-unknown -O -C opt-level=z -C lto=fat \
//!         -C panic=abort --crate-type=cdylib wasm/kernel.rs -o /tmp/k.wasm
//!   wasm-opt -Oz --strip-debug /tmp/k.wasm -o wasm/kernel.wasm
//!
//! Every exported value is exact integer / rational arithmetic — the same
//! p/q contract the rest of the constellation runs on.
//!
//! M1 additions: exact `i32/i32` rationals (reduce/add/sub/mul/div/cmp) and
//! Gaussian-integer primality (ℤ[i]) with a deterministic 64-bit Miller–Rabin.
//! Two-value results are packed into one `u64`: high 32 bits = first, low 32 =
//! second (both signed i32 two's-complement), so JS decodes with BigInt.

#![no_std]

#[panic_handler]
fn _panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/* ── helpers ─────────────────────────────────────────────────────────────── */

#[inline]
fn pack2(a: i32, b: i32) -> u64 {
    ((a as u32 as u64) << 32) | (b as u32 as u64)
}

#[inline]
fn gcd_u64(mut a: u64, mut b: u64) -> u64 {
    if a == 0 { return b; }
    if b == 0 { return a; }
    let shift = (a | b).trailing_zeros();
    a >>= a.trailing_zeros();
    loop {
        b >>= b.trailing_zeros();
        if a > b { core::mem::swap(&mut a, &mut b); }
        b -= a;
        if b == 0 { break; }
    }
    a << shift
}

/// Reduce `num/den` to lowest terms with the sign carried on the numerator.
/// `den == 0` returns the sentinel `(0, 0)`.
fn norm_rat(num: i64, den: i64) -> u64 {
    if den == 0 { return pack2(0, 0); }
    let (mut n, mut d) = (num, den);
    if d < 0 { n = -n; d = -d; }
    let g = gcd_u64(n.unsigned_abs(), d as u64).max(1) as i64;
    pack2((n / g) as i32, (d / g) as i32)
}

/* ── rational arithmetic (exact, never rounds) ───────────────────────────── */

#[no_mangle]
pub extern "C" fn rat_reduce(num: i32, den: i32) -> u64 {
    norm_rat(num as i64, den as i64)
}

#[no_mangle]
pub extern "C" fn rat_add(an: i32, ad: i32, bn: i32, bd: i32) -> u64 {
    let n = (an as i64) * (bd as i64) + (bn as i64) * (ad as i64);
    let d = (ad as i64) * (bd as i64);
    norm_rat(n, d)
}

#[no_mangle]
pub extern "C" fn rat_sub(an: i32, ad: i32, bn: i32, bd: i32) -> u64 {
    let n = (an as i64) * (bd as i64) - (bn as i64) * (ad as i64);
    let d = (ad as i64) * (bd as i64);
    norm_rat(n, d)
}

#[no_mangle]
pub extern "C" fn rat_mul(an: i32, ad: i32, bn: i32, bd: i32) -> u64 {
    norm_rat((an as i64) * (bn as i64), (ad as i64) * (bd as i64))
}

#[no_mangle]
pub extern "C" fn rat_div(an: i32, ad: i32, bn: i32, bd: i32) -> u64 {
    if bn == 0 { return pack2(0, 0); }
    norm_rat((an as i64) * (bd as i64), (ad as i64) * (bn as i64))
}

#[no_mangle]
pub extern "C" fn rat_cmp(an: i32, ad: i32, bn: i32, bd: i32) -> i32 {
    let l = (an as i64) * (bd as i64);
    let r = (bn as i64) * (ad as i64);
    if l < r { -1 } else if l > r { 1 } else { 0 }
}

/* ── deterministic 64-bit Miller–Rabin ───────────────────────────────────── */

#[inline]
fn mul_mod(a: u64, b: u64, m: u64) -> u64 {
    ((a as u128 * b as u128) % (m as u128)) as u64
}

fn pow_mod(mut base: u64, mut exp: u64, m: u64) -> u64 {
    let mut r = 1u64 % m;
    base %= m;
    while exp > 0 {
        if exp & 1 == 1 { r = mul_mod(r, base, m); }
        base = mul_mod(base, base, m);
        exp >>= 1;
    }
    r
}

fn is_prime_u64(n: u64) -> bool {
    if n < 2 { return false; }
    for p in [2u64, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37] {
        if n == p { return true; }
        if n % p == 0 { return false; }
    }
    let mut d = n - 1;
    let mut s = 0u32;
    while d & 1 == 0 { d >>= 1; s += 1; }
    // deterministic for all 64-bit n
    'base: for a in [2u64, 325, 9375, 28178, 450775, 9780504, 1795265022] {
        if a % n == 0 { continue; }
        let mut x = pow_mod(a, d, n);
        if x == 1 || x == n - 1 { continue; }
        for _ in 0..s.saturating_sub(1) {
            x = mul_mod(x, x, n);
            if x == n - 1 { continue 'base; }
        }
        return false;
    }
    true
}

/* ── Gaussian integers ℤ[i] ──────────────────────────────────────────────── */

#[no_mangle]
pub extern "C" fn gaussian_norm(a: i32, b: i32) -> u64 {
    (a as i64 * a as i64 + b as i64 * b as i64) as u64
}

/// `a+bi` is a Gaussian prime iff (one part zero) the other is an integer
/// prime ≡ 3 (mod 4), or (both nonzero) its norm a²+b² is an integer prime.
#[no_mangle]
pub extern "C" fn gaussian_is_prime(a: i32, b: i32) -> i32 {
    if a == 0 && b == 0 { return 0; }
    if a == 0 {
        let n = b.unsigned_abs() as u64;
        return (n % 4 == 3 && is_prime_u64(n)) as i32;
    }
    if b == 0 {
        let n = a.unsigned_abs() as u64;
        return (n % 4 == 3 && is_prime_u64(n)) as i32;
    }
    let norm = gaussian_norm(a, b);
    is_prime_u64(norm) as i32
}

/// Packed complex multiply: real in high 32 bits, imaginary in low 32.
#[no_mangle]
pub extern "C" fn gaussian_mul(ar: i32, ai: i32, br: i32, bi: i32) -> u64 {
    let re = (ar as i64) * (br as i64) - (ai as i64) * (bi as i64);
    let im = (ar as i64) * (bi as i64) + (ai as i64) * (br as i64);
    pack2(re as i32, im as i32)
}

/* ── legacy kernel (unchanged) ───────────────────────────────────────────── */

/// Stein's binary GCD — O(bits) shifts and subtracts, no division.
#[no_mangle]
pub extern "C" fn gcd_u32(mut a: u32, mut b: u32) -> u32 {
    if a == 0 { return b; }
    if b == 0 { return a; }
    let shift = (a | b).trailing_zeros();
    a >>= a.trailing_zeros();
    loop {
        b >>= b.trailing_zeros();
        if a > b { core::mem::swap(&mut a, &mut b); }
        b -= a;
        if b == 0 { break; }
    }
    a << shift
}

/// Exact rational comparison: an/ad vs bn/bd by 64-bit cross-multiply.
#[no_mangle]
pub extern "C" fn pq_cmp(an: u32, ad: u32, bn: u32, bd: u32) -> i32 {
    let l = (an as u64) * (bd as u64);
    let r = (bn as u64) * (ad as u64);
    if l < r { -1 } else if l > r { 1 } else { 0 }
}

/// Packed SPQT base-243 seal: five trits {−1,0,+1} → one byte 0..242.
#[no_mangle]
pub extern "C" fn spqt5(a: i32, b: i32, c: i32, d: i32, e: i32) -> u32 {
    let digit = |t: i32| (t + 1) as u32;
    digit(a) + 3 * digit(b) + 9 * digit(c) + 27 * digit(d) + 81 * digit(e)
}

/// Phase accumulator for a 432 Hz (or any) integer tone.
#[no_mangle]
pub extern "C" fn wave_phase(t: u32, hz: u32, rate: u32) -> u32 {
    if rate == 0 { return 0; }
    let r = rate as u64;
    let acc = ((t as u64) * (hz as u64)) % r;
    ((acc << 32) / r) as u32
}

/// Kleene NAND over {−1, +1}: the constitutional gate of the substrate.
#[no_mangle]
pub extern "C" fn ternary_nand(a: i32, b: i32) -> i32 {
    if a == 1 && b == 1 { -1 } else { 1 }
}
