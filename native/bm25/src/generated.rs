mod pruv_impl {
#[allow(unused_macros)]
macro_rules! assert { ($($t:tt)*) => { core::assert!($($t)*) } }
#[allow(unused_macros)]
macro_rules! eprintln { ($($t:tt)*) => { std::eprintln!($($t)*) } }
#[allow(unused_macros)]
macro_rules! format_args { ($($t:tt)*) => { core::format_args!($($t)*) } }
#[allow(unused_macros)]
macro_rules! matches { ($($t:tt)*) => { core::matches!($($t)*) } }
#[allow(unused_macros)]
macro_rules! panic { ($($t:tt)*) => { core::panic!($($t)*) } }
#[allow(unused_macros)]
macro_rules! println { ($($t:tt)*) => { std::println!($($t)*) } }
#[allow(unused_macros)]
macro_rules! unreachable { ($($t:tt)*) => { core::unreachable!($($t)*) } }
#[allow(unused_macros)]
macro_rules! vec { ($($t:tt)*) => { std::vec!($($t)*) } }
#[allow(dead_code, non_camel_case_types, non_snake_case, private_interfaces)]
#[derive(Clone, Debug)]
enum pruv_m_t_1_4_Term { One(u32, u32), Many(::std::vec::Vec<u32>) }

#[allow(dead_code, non_camel_case_types, non_snake_case, private_interfaces)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct pruv_m_t_1_7_Numeric { key: i64, id: i64 }

#[allow(dead_code, non_camel_case_types, non_snake_case, private_interfaces)]
#[derive(Clone, Debug)]
struct pruv_m_t_1_5_Index { full: bool, ids: ::std::collections::HashMap<::std::boxed::Box<str>, i64, ::std::hash::BuildHasherDefault<pruv_FxHasher>>, terms: ::std::vec::Vec<pruv_m_t_1_4_Term> }


#[allow(dead_code)]
#[inline(always)]
fn pruv_str_boundary(a: &str, i: i64) -> bool { i >= 0 && (i as u64) <= (a.len() as u64) && a.is_char_boundary(i as usize) }

::std::thread_local! { static PRUV_CTX: ::std::cell::Cell<&'static str> = ::std::cell::Cell::new(""); }
#[allow(dead_code)]
struct PruvCtx;
impl ::std::ops::Drop for PruvCtx { fn drop(&mut self) { PRUV_CTX.with(|c| c.set("")); } }
#[allow(dead_code)]
fn pruv_ctx(name: &'static str) -> PruvCtx { PRUV_CTX.with(|c| c.set(name)); PruvCtx }
#[allow(dead_code)]
#[cold]
#[inline(never)]
fn pruv_ud(what: &str) -> ! {
    let c: &'static str = PRUV_CTX.with(|c| c.get());
    if c.is_empty() { panic!("pruv: requires undefined: {}", what) } else { panic!("pruv: foreign contract undefined: {}: {}", c, what) }
}
#[allow(dead_code)]
#[inline(always)]
fn pruv_cidx(a: &[i64], i: i128) -> i128 { if i >= 0 && i < (a.len() as i128) { a[i as usize] as i128 } else { pruv_ud("array index out of range") } }
#[allow(dead_code)]
#[inline(always)]
fn pruv_cadd(a: i128, b: i128) -> i128 { a.checked_add(b).unwrap_or_else(|| pruv_ud("i128 overflow in +")) }
#[allow(dead_code)]
#[inline(always)]
fn pruv_csub(a: i128, b: i128) -> i128 { a.checked_sub(b).unwrap_or_else(|| pruv_ud("i128 overflow in -")) }
#[allow(dead_code)]
#[inline(always)]
fn pruv_cmul(a: i128, b: i128) -> i128 { a.checked_mul(b).unwrap_or_else(|| pruv_ud("i128 overflow in *")) }
#[allow(dead_code)]
#[inline(always)]
fn pruv_cneg(a: i128) -> i128 { a.checked_neg().unwrap_or_else(|| pruv_ud("i128 overflow in unary -")) }
#[allow(dead_code)]
#[inline(always)]
fn pruv_cdiv(a: i128, b: i128) -> i128 { if b == 0 { pruv_ud("division by zero in /") } a.checked_div_euclid(b).unwrap_or_else(|| pruv_ud("i128 overflow in /")) }
#[allow(dead_code)]
#[inline(always)]
fn pruv_crem(a: i128, b: i128) -> i128 { if b == 0 { pruv_ud("division by zero in %") } if b == -1 { return 0 } a.checked_rem_euclid(b).unwrap_or_else(|| pruv_ud("i128 overflow in %")) }

#[allow(dead_code)]
#[inline(always)]
fn pruv_cidx_u8(a: &[u8], i: i128) -> i128 { if i >= 0 && i < (a.len() as i128) { a[i as usize] as i128 } else { pruv_ud("array index out of range") } }

#[allow(dead_code)]
#[inline(always)]
fn pruv_cidx_str(a: &str, i: i128) -> i128 { if i >= 0 && i < (a.len() as i128) { a.as_bytes()[i as usize] as i128 } else { pruv_ud("array index out of range") } }
#[allow(dead_code)]
#[inline(always)]
fn pruv_cboundary(a: &str, i: i128) -> bool { i >= 0 && i <= (a.len() as i128) && a.is_char_boundary(i as usize) }

#[allow(dead_code, non_camel_case_types, non_snake_case, unused_variables)]
#[derive(Clone, Copy, PartialEq, Eq)]
struct pruv_contract__pruv_m_t_1_7_Numeric { key: i128, id: i128 }
#[allow(dead_code, non_camel_case_types, non_snake_case, unused_variables)]
#[inline(always)]
fn pruv_to_c__pruv_m_t_1_7_Numeric(v: pruv_m_t_1_7_Numeric) -> pruv_contract__pruv_m_t_1_7_Numeric { pruv_contract__pruv_m_t_1_7_Numeric { key: (v.key as i128), id: (v.id as i128) } }

#[allow(dead_code)]
#[cold]
#[inline(never)]
fn pruv_g6_req(name: &str, what: &str) -> ! { panic!("pruv: foreign requires violated: {}: {}", name, what) }
#[allow(dead_code)]
#[cold]
#[inline(never)]
fn pruv_g6_ens(name: &str, what: &str) -> ! { panic!("pruv: foreign ensures violated: {}: {}", name, what) }
#[allow(dead_code)]
#[cold]
#[inline(never)]
fn pruv_g6_repr(what: &str) -> ! { panic!("pruv: invalid representation: {}", what) }
#[allow(dead_code)]
#[inline(always)]
fn pruv_g6_charge(budget: &mut i64, n: usize) { let n: i64 = if n > (i64::MAX as usize) { i64::MAX } else { n as i64 }; *budget = budget.saturating_sub(n); if *budget < 0 { pruv_ud("budget") } }

// Stable Fx algorithm from rustc-hash 2.1.4 (Rust Project Developers, MIT/Apache-2.0).
// Deterministic per target. Use the standard map for untrusted keys.
#[allow(non_camel_case_types)]
#[derive(Default, Clone)]
pub struct pruv_FxHasher(usize);

impl ::std::hash::Hasher for pruv_FxHasher {
    #[inline]
    fn write_usize(&mut self, word: usize) {
        #[cfg(target_pointer_width = "64")]
        let factor = 0xf1357aea2e62a9c5;
        #[cfg(target_pointer_width = "32")]
        let factor = 0x93d765dd;
        self.0 = self.0.wrapping_add(word).wrapping_mul(factor);
    }
    #[inline]
    fn write_u8(&mut self, n: u8) { self.write_usize(n as usize); }
    #[inline]
    fn write_u16(&mut self, n: u16) { self.write_usize(n as usize); }
    #[inline]
    fn write_u32(&mut self, n: u32) { self.write_usize(n as usize); }
    #[inline]
    fn write_u64(&mut self, n: u64) {
        self.write_usize(n as usize);
        #[cfg(target_pointer_width = "32")]
        self.write_usize((n >> 32) as usize);
    }
    #[inline]
    fn write_u128(&mut self, n: u128) {
        self.write_u64(n as u64);
        self.write_u64((n >> 64) as u64);
    }
    #[inline]
    fn finish(&self) -> u64 {
        #[cfg(target_pointer_width = "64")]
        { self.0.rotate_left(26) as u64 }
        #[cfg(target_pointer_width = "32")]
        { (self.0.rotate_left(15) ^ self.0) as u64 }
    }
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        #[inline]
        fn mix(a: u64, b: u64) -> u64 {
            if cfg!(any(all(target_pointer_width = "64", not(any(target_arch = "sparc64", target_arch = "wasm64"))),
                        target_arch = "aarch64", target_arch = "x86_64",
                        all(target_family = "wasm", target_feature = "wide-arithmetic"))) {
                let product = (a as u128) * (b as u128);
                product as u64 ^ (product >> 64) as u64
            } else {
                (a as u32 as u64 * (b >> 32)) ^ ((a >> 32) * b as u32 as u64).rotate_right(32)
            }
        }
        use ::std::convert::TryInto;
        let word = |s: &[u8]| u64::from_le_bytes(s[..8].try_into().unwrap());
        let mut left = 0x243f6a8885a308d3u64;
        let mut right = 0x13198a2e03707344u64;
        let n = bytes.len();
        match n {
            0 => {}
            1..=3 => {
                left ^= bytes[0] as u64;
                right ^= u16::from_le_bytes([bytes[n / 2], bytes[n - 1]]) as u64;
            }
            4..=7 => {
                left ^= u32::from_le_bytes(bytes[..4].try_into().unwrap()) as u64;
                right ^= u32::from_le_bytes(bytes[n - 4..].try_into().unwrap()) as u64;
            }
            _ => {
                let mut tail = bytes;
                while tail.len() > 16 {
                    let block = mix(left ^ word(tail), 0xa4093822299f31d0 ^ word(&tail[8..]));
                    left = right;
                    right = block;
                    tail = &tail[16..];
                }
                left ^= word(&bytes[n.saturating_sub(16)..]);
                right ^= word(&bytes[n - 8..]);
            }
        }
        self.write_u64(mix(left, right) ^ n as u64);
    }
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_g6_map_get__boxed_str__i__n2_Fx_0(m: &::std::collections::HashMap<::std::boxed::Box<str>, i64, ::std::hash::BuildHasherDefault<pruv_FxHasher>>, k: &str) -> ::std::option::Option<i64> {
    let pruv_r: ::std::option::Option<i64> = m.get(k).copied();
    pruv_r
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_g6_string_from(text: &str) -> ::std::string::String {
    let pruv_r: ::std::string::String = text.to_string();
    pruv_r
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_g6_str_parse_i64(t: &str) -> ::std::option::Option<i64> {
    t.parse::<i64>().ok()
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_g6_string_into_str(s: ::std::string::String) -> ::std::string::String {
    s
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_g6_map_new__boxed_str__i__n2_Fx_0() -> ::std::collections::HashMap<::std::boxed::Box<str>, i64, ::std::hash::BuildHasherDefault<pruv_FxHasher>> {
    let pruv_r: ::std::collections::HashMap<::std::boxed::Box<str>, i64, ::std::hash::BuildHasherDefault<pruv_FxHasher>> = ::std::default::Default::default();
    pruv_r
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_g6_vec_new__n8_1_4_Term_0() -> ::std::vec::Vec<pruv_m_t_1_4_Term> {
    let pruv_r: ::std::vec::Vec<pruv_m_t_1_4_Term> = ::std::vec::Vec::<pruv_m_t_1_4_Term>::new();
    pruv_r
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_g6_vec_new__n11_1_7_Numeric_0() -> ::std::vec::Vec<pruv_m_t_1_7_Numeric> {
    let pruv_r: ::std::vec::Vec<pruv_m_t_1_7_Numeric> = ::std::vec::Vec::<pruv_m_t_1_7_Numeric>::new();
    pruv_r
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_g6_string_with_capacity(n: i64) -> ::std::string::String {
    if !(n >= 0 && n <= (1i64 << 40)) { pruv_g6_req("string_with_capacity", "0 <= n && n <= 2^40"); }
    let pruv_r: ::std::string::String = ::std::string::String::with_capacity(if n >= 0 && n <= (1i64 << 40) { n as usize } else { pruv_g6_repr("capacity") });
    pruv_r
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_g6_string_push_f64(mut s: ::std::string::String, x: f64) -> ::std::string::String {
    { use ::std::fmt::Write as _; let _ = ::std::write!(s, "{}", x); }
    s
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_g6_string_new() -> ::std::string::String {
    let pruv_r: ::std::string::String = ::std::string::String::new();
    pruv_r
}

#[inline(always)] fn pruv_unicode_is_letter(c: char) -> bool { let v = c as u32; if v < 0x80 { matches!(v, 0x41..=0x5A | 0x61..=0x7A | 0xAA | 0xB5 | 0xBA | 0xC0..=0xD6 | 0xD8..=0xF6 | 0xF8..=0x2C1 | 0x2C6..=0x2D1
            | 0x2E0..=0x2E4 | 0x2EC | 0x2EE | 0x370..=0x374 | 0x376..=0x377 | 0x37A..=0x37D | 0x37F | 0x386 |
            0x388..=0x38A | 0x38C | 0x38E..=0x3A1 | 0x3A3..=0x3F5 | 0x3F7..=0x481 | 0x48A..=0x52F | 0x531..=0x556 |
            0x559 | 0x560..=0x588 | 0x5D0..=0x5EA | 0x5EF..=0x5F2 | 0x620..=0x64A | 0x66E..=0x66F | 0x671..=0x6D3 |
            0x6D5 | 0x6E5..=0x6E6 | 0x6EE..=0x6EF | 0x6FA..=0x6FC | 0x6FF | 0x710 | 0x712..=0x72F | 0x74D..=0x7A5 |
            0x7B1 | 0x7CA..=0x7EA | 0x7F4..=0x7F5 | 0x7FA | 0x800..=0x815 | 0x81A | 0x824 | 0x828 | 0x840..=0x858 |
            0x860..=0x86A | 0x870..=0x887 | 0x889..=0x88F | 0x8A0..=0x8C9 | 0x904..=0x939 | 0x93D | 0x950 |
            0x958..=0x961 | 0x971..=0x980 | 0x985..=0x98C | 0x98F..=0x990 | 0x993..=0x9A8 | 0x9AA..=0x9B0 | 0x9B2 |
            0x9B6..=0x9B9 | 0x9BD | 0x9CE | 0x9DC..=0x9DD | 0x9DF..=0x9E1 | 0x9F0..=0x9F1 | 0x9FC | 0xA05..=0xA0A |
            0xA0F..=0xA10 | 0xA13..=0xA28 | 0xA2A..=0xA30 | 0xA32..=0xA33 | 0xA35..=0xA36 | 0xA38..=0xA39 |
            0xA59..=0xA5C | 0xA5E | 0xA72..=0xA74 | 0xA85..=0xA8D | 0xA8F..=0xA91 | 0xA93..=0xAA8 | 0xAAA..=0xAB0 |
            0xAB2..=0xAB3 | 0xAB5..=0xAB9 | 0xABD | 0xAD0 | 0xAE0..=0xAE1 | 0xAF9 | 0xB05..=0xB0C | 0xB0F..=0xB10 |
            0xB13..=0xB28 | 0xB2A..=0xB30 | 0xB32..=0xB33 | 0xB35..=0xB39 | 0xB3D | 0xB5C..=0xB5D | 0xB5F..=0xB61 |
            0xB71 | 0xB83 | 0xB85..=0xB8A | 0xB8E..=0xB90 | 0xB92..=0xB95 | 0xB99..=0xB9A | 0xB9C | 0xB9E..=0xB9F |
            0xBA3..=0xBA4 | 0xBA8..=0xBAA | 0xBAE..=0xBB9 | 0xBD0 | 0xC05..=0xC0C | 0xC0E..=0xC10 | 0xC12..=0xC28 |
            0xC2A..=0xC39 | 0xC3D | 0xC58..=0xC5A | 0xC5C..=0xC5D | 0xC60..=0xC61 | 0xC80 | 0xC85..=0xC8C |
            0xC8E..=0xC90 | 0xC92..=0xCA8 | 0xCAA..=0xCB3 | 0xCB5..=0xCB9 | 0xCBD | 0xCDC..=0xCDE | 0xCE0..=0xCE1 |
            0xCF1..=0xCF2 | 0xD04..=0xD0C | 0xD0E..=0xD10 | 0xD12..=0xD3A | 0xD3D | 0xD4E | 0xD54..=0xD56 |
            0xD5F..=0xD61 | 0xD7A..=0xD7F | 0xD85..=0xD96 | 0xD9A..=0xDB1 | 0xDB3..=0xDBB | 0xDBD | 0xDC0..=0xDC6 |
            0xE01..=0xE30 | 0xE32..=0xE33 | 0xE40..=0xE46 | 0xE81..=0xE82 | 0xE84 | 0xE86..=0xE8A | 0xE8C..=0xEA3 |
            0xEA5 | 0xEA7..=0xEB0 | 0xEB2..=0xEB3 | 0xEBD | 0xEC0..=0xEC4 | 0xEC6 | 0xEDC..=0xEDF | 0xF00 |
            0xF40..=0xF47 | 0xF49..=0xF6C | 0xF88..=0xF8C | 0x1000..=0x102A | 0x103F | 0x1050..=0x1055 |
            0x105A..=0x105D | 0x1061 | 0x1065..=0x1066 | 0x106E..=0x1070 | 0x1075..=0x1081 | 0x108E | 0x10A0..=0x10C5
            | 0x10C7 | 0x10CD | 0x10D0..=0x10FA | 0x10FC..=0x1248 | 0x124A..=0x124D | 0x1250..=0x1256 | 0x1258 |
            0x125A..=0x125D | 0x1260..=0x1288 | 0x128A..=0x128D | 0x1290..=0x12B0 | 0x12B2..=0x12B5 | 0x12B8..=0x12BE
            | 0x12C0 | 0x12C2..=0x12C5 | 0x12C8..=0x12D6 | 0x12D8..=0x1310 | 0x1312..=0x1315 | 0x1318..=0x135A |
            0x1380..=0x138F | 0x13A0..=0x13F5 | 0x13F8..=0x13FD | 0x1401..=0x166C | 0x166F..=0x167F | 0x1681..=0x169A
            | 0x16A0..=0x16EA | 0x16F1..=0x16F8 | 0x1700..=0x1711 | 0x171F..=0x1731 | 0x1740..=0x1751 |
            0x1760..=0x176C | 0x176E..=0x1770 | 0x1780..=0x17B3 | 0x17D7 | 0x17DC | 0x1820..=0x1878 | 0x1880..=0x1884
            | 0x1887..=0x18A8 | 0x18AA | 0x18B0..=0x18F5 | 0x1900..=0x191E | 0x1950..=0x196D | 0x1970..=0x1974 |
            0x1980..=0x19AB | 0x19B0..=0x19C9 | 0x1A00..=0x1A16 | 0x1A20..=0x1A54 | 0x1AA7 | 0x1B05..=0x1B33 |
            0x1B45..=0x1B4C | 0x1B83..=0x1BA0 | 0x1BAE..=0x1BAF | 0x1BBA..=0x1BE5 | 0x1C00..=0x1C23 | 0x1C4D..=0x1C4F
            | 0x1C5A..=0x1C7D | 0x1C80..=0x1C8A | 0x1C90..=0x1CBA | 0x1CBD..=0x1CBF | 0x1CE9..=0x1CEC |
            0x1CEE..=0x1CF3 | 0x1CF5..=0x1CF6 | 0x1CFA | 0x1D00..=0x1DBF | 0x1E00..=0x1F15 | 0x1F18..=0x1F1D |
            0x1F20..=0x1F45 | 0x1F48..=0x1F4D | 0x1F50..=0x1F57 | 0x1F59 | 0x1F5B | 0x1F5D | 0x1F5F..=0x1F7D |
            0x1F80..=0x1FB4 | 0x1FB6..=0x1FBC | 0x1FBE | 0x1FC2..=0x1FC4 | 0x1FC6..=0x1FCC | 0x1FD0..=0x1FD3 |
            0x1FD6..=0x1FDB | 0x1FE0..=0x1FEC | 0x1FF2..=0x1FF4 | 0x1FF6..=0x1FFC | 0x2071 | 0x207F | 0x2090..=0x209C
            | 0x2102 | 0x2107 | 0x210A..=0x2113 | 0x2115 | 0x2119..=0x211D | 0x2124 | 0x2126 | 0x2128 |
            0x212A..=0x212D | 0x212F..=0x2139 | 0x213C..=0x213F | 0x2145..=0x2149 | 0x214E | 0x2183..=0x2184 |
            0x2C00..=0x2CE4 | 0x2CEB..=0x2CEE | 0x2CF2..=0x2CF3 | 0x2D00..=0x2D25 | 0x2D27 | 0x2D2D | 0x2D30..=0x2D67
            | 0x2D6F | 0x2D80..=0x2D96 | 0x2DA0..=0x2DA6 | 0x2DA8..=0x2DAE | 0x2DB0..=0x2DB6 | 0x2DB8..=0x2DBE |
            0x2DC0..=0x2DC6 | 0x2DC8..=0x2DCE | 0x2DD0..=0x2DD6 | 0x2DD8..=0x2DDE | 0x2E2F | 0x3005..=0x3006 |
            0x3031..=0x3035 | 0x303B..=0x303C | 0x3041..=0x3096 | 0x309D..=0x309F | 0x30A1..=0x30FA | 0x30FC..=0x30FF
            | 0x3105..=0x312F | 0x3131..=0x318E | 0x31A0..=0x31BF | 0x31F0..=0x31FF | 0x3400..=0x4DBF |
            0x4E00..=0xA48C | 0xA4D0..=0xA4FD | 0xA500..=0xA60C | 0xA610..=0xA61F | 0xA62A..=0xA62B | 0xA640..=0xA66E
            | 0xA67F..=0xA69D | 0xA6A0..=0xA6E5 | 0xA717..=0xA71F | 0xA722..=0xA788 | 0xA78B..=0xA7DC |
            0xA7F1..=0xA801 | 0xA803..=0xA805 | 0xA807..=0xA80A | 0xA80C..=0xA822 | 0xA840..=0xA873 | 0xA882..=0xA8B3
            | 0xA8F2..=0xA8F7 | 0xA8FB | 0xA8FD..=0xA8FE | 0xA90A..=0xA925 | 0xA930..=0xA946 | 0xA960..=0xA97C |
            0xA984..=0xA9B2 | 0xA9CF | 0xA9E0..=0xA9E4 | 0xA9E6..=0xA9EF | 0xA9FA..=0xA9FE | 0xAA00..=0xAA28 |
            0xAA40..=0xAA42 | 0xAA44..=0xAA4B | 0xAA60..=0xAA76 | 0xAA7A | 0xAA7E..=0xAAAF | 0xAAB1 | 0xAAB5..=0xAAB6
            | 0xAAB9..=0xAABD | 0xAAC0 | 0xAAC2 | 0xAADB..=0xAADD | 0xAAE0..=0xAAEA | 0xAAF2..=0xAAF4 |
            0xAB01..=0xAB06 | 0xAB09..=0xAB0E | 0xAB11..=0xAB16 | 0xAB20..=0xAB26 | 0xAB28..=0xAB2E | 0xAB30..=0xAB5A
            | 0xAB5C..=0xAB69 | 0xAB70..=0xABE2 | 0xAC00..=0xD7A3 | 0xD7B0..=0xD7C6 | 0xD7CB..=0xD7FB |
            0xF900..=0xFA6D | 0xFA70..=0xFAD9 | 0xFB00..=0xFB06 | 0xFB13..=0xFB17 | 0xFB1D | 0xFB1F..=0xFB28 |
            0xFB2A..=0xFB36 | 0xFB38..=0xFB3C | 0xFB3E | 0xFB40..=0xFB41 | 0xFB43..=0xFB44 | 0xFB46..=0xFBB1 |
            0xFBD3..=0xFD3D | 0xFD50..=0xFD8F | 0xFD92..=0xFDC7 | 0xFDF0..=0xFDFB | 0xFE70..=0xFE74 | 0xFE76..=0xFEFC
            | 0xFF21..=0xFF3A | 0xFF41..=0xFF5A | 0xFF66..=0xFFBE | 0xFFC2..=0xFFC7 | 0xFFCA..=0xFFCF |
            0xFFD2..=0xFFD7 | 0xFFDA..=0xFFDC | 0x10000..=0x1000B | 0x1000D..=0x10026 | 0x10028..=0x1003A |
            0x1003C..=0x1003D | 0x1003F..=0x1004D | 0x10050..=0x1005D | 0x10080..=0x100FA | 0x10280..=0x1029C |
            0x102A0..=0x102D0 | 0x10300..=0x1031F | 0x1032D..=0x10340 | 0x10342..=0x10349 | 0x10350..=0x10375 |
            0x10380..=0x1039D | 0x103A0..=0x103C3 | 0x103C8..=0x103CF | 0x10400..=0x1049D | 0x104B0..=0x104D3 |
            0x104D8..=0x104FB | 0x10500..=0x10527 | 0x10530..=0x10563 | 0x10570..=0x1057A | 0x1057C..=0x1058A |
            0x1058C..=0x10592 | 0x10594..=0x10595 | 0x10597..=0x105A1 | 0x105A3..=0x105B1 | 0x105B3..=0x105B9 |
            0x105BB..=0x105BC | 0x105C0..=0x105F3 | 0x10600..=0x10736 | 0x10740..=0x10755 | 0x10760..=0x10767 |
            0x10780..=0x10785 | 0x10787..=0x107B0 | 0x107B2..=0x107BA | 0x10800..=0x10805 | 0x10808 |
            0x1080A..=0x10835 | 0x10837..=0x10838 | 0x1083C | 0x1083F..=0x10855 | 0x10860..=0x10876 |
            0x10880..=0x1089E | 0x108E0..=0x108F2 | 0x108F4..=0x108F5 | 0x10900..=0x10915 | 0x10920..=0x10939 |
            0x10940..=0x10959 | 0x10980..=0x109B7 | 0x109BE..=0x109BF | 0x10A00 | 0x10A10..=0x10A13 |
            0x10A15..=0x10A17 | 0x10A19..=0x10A35 | 0x10A60..=0x10A7C | 0x10A80..=0x10A9C | 0x10AC0..=0x10AC7 |
            0x10AC9..=0x10AE4 | 0x10B00..=0x10B35 | 0x10B40..=0x10B55 | 0x10B60..=0x10B72 | 0x10B80..=0x10B91 |
            0x10C00..=0x10C48 | 0x10C80..=0x10CB2 | 0x10CC0..=0x10CF2 | 0x10D00..=0x10D23 | 0x10D4A..=0x10D65 |
            0x10D6F..=0x10D85 | 0x10E80..=0x10EA9 | 0x10EB0..=0x10EB1 | 0x10EC2..=0x10EC7 | 0x10F00..=0x10F1C |
            0x10F27 | 0x10F30..=0x10F45 | 0x10F70..=0x10F81 | 0x10FB0..=0x10FC4 | 0x10FE0..=0x10FF6 |
            0x11003..=0x11037 | 0x11071..=0x11072 | 0x11075 | 0x11083..=0x110AF | 0x110D0..=0x110E8 |
            0x11103..=0x11126 | 0x11144 | 0x11147 | 0x11150..=0x11172 | 0x11176 | 0x11183..=0x111B2 |
            0x111C1..=0x111C4 | 0x111DA | 0x111DC | 0x11200..=0x11211 | 0x11213..=0x1122B | 0x1123F..=0x11240 |
            0x11280..=0x11286 | 0x11288 | 0x1128A..=0x1128D | 0x1128F..=0x1129D | 0x1129F..=0x112A8 |
            0x112B0..=0x112DE | 0x11305..=0x1130C | 0x1130F..=0x11310 | 0x11313..=0x11328 | 0x1132A..=0x11330 |
            0x11332..=0x11333 | 0x11335..=0x11339 | 0x1133D | 0x11350 | 0x1135D..=0x11361 | 0x11380..=0x11389 |
            0x1138B | 0x1138E | 0x11390..=0x113B5 | 0x113B7 | 0x113D1 | 0x113D3 | 0x11400..=0x11434 |
            0x11447..=0x1144A | 0x1145F..=0x11461 | 0x11480..=0x114AF | 0x114C4..=0x114C5 | 0x114C7 |
            0x11580..=0x115AE | 0x115D8..=0x115DB | 0x11600..=0x1162F | 0x11644 | 0x11680..=0x116AA | 0x116B8 |
            0x11700..=0x1171A | 0x11740..=0x11746 | 0x11800..=0x1182B | 0x118A0..=0x118DF | 0x118FF..=0x11906 |
            0x11909 | 0x1190C..=0x11913 | 0x11915..=0x11916 | 0x11918..=0x1192F | 0x1193F | 0x11941 |
            0x119A0..=0x119A7 | 0x119AA..=0x119D0 | 0x119E1 | 0x119E3 | 0x11A00 | 0x11A0B..=0x11A32 | 0x11A3A |
            0x11A50 | 0x11A5C..=0x11A89 | 0x11A9D | 0x11AB0..=0x11AF8 | 0x11BC0..=0x11BE0 | 0x11C00..=0x11C08 |
            0x11C0A..=0x11C2E | 0x11C40 | 0x11C72..=0x11C8F | 0x11D00..=0x11D06 | 0x11D08..=0x11D09 |
            0x11D0B..=0x11D30 | 0x11D46 | 0x11D60..=0x11D65 | 0x11D67..=0x11D68 | 0x11D6A..=0x11D89 | 0x11D98 |
            0x11DB0..=0x11DDB | 0x11EE0..=0x11EF2 | 0x11F02 | 0x11F04..=0x11F10 | 0x11F12..=0x11F33 | 0x11FB0 |
            0x12000..=0x12399 | 0x12480..=0x12543 | 0x12F90..=0x12FF0 | 0x13000..=0x1342F | 0x13441..=0x13446 |
            0x13460..=0x143FA | 0x14400..=0x14646 | 0x16100..=0x1611D | 0x16800..=0x16A38 | 0x16A40..=0x16A5E |
            0x16A70..=0x16ABE | 0x16AD0..=0x16AED | 0x16B00..=0x16B2F | 0x16B40..=0x16B43 | 0x16B63..=0x16B77 |
            0x16B7D..=0x16B8F | 0x16D40..=0x16D6C | 0x16E40..=0x16E7F | 0x16EA0..=0x16EB8 | 0x16EBB..=0x16ED3 |
            0x16F00..=0x16F4A | 0x16F50 | 0x16F93..=0x16F9F | 0x16FE0..=0x16FE1 | 0x16FE3 | 0x16FF2..=0x16FF3 |
            0x17000..=0x18CD5 | 0x18CFF..=0x18D1E | 0x18D80..=0x18DF2 | 0x1AFF0..=0x1AFF3 | 0x1AFF5..=0x1AFFB |
            0x1AFFD..=0x1AFFE | 0x1B000..=0x1B122 | 0x1B132 | 0x1B150..=0x1B152 | 0x1B155 | 0x1B164..=0x1B167 |
            0x1B170..=0x1B2FB | 0x1BC00..=0x1BC6A | 0x1BC70..=0x1BC7C | 0x1BC80..=0x1BC88 | 0x1BC90..=0x1BC99 |
            0x1D400..=0x1D454 | 0x1D456..=0x1D49C | 0x1D49E..=0x1D49F | 0x1D4A2 | 0x1D4A5..=0x1D4A6 |
            0x1D4A9..=0x1D4AC | 0x1D4AE..=0x1D4B9 | 0x1D4BB | 0x1D4BD..=0x1D4C3 | 0x1D4C5..=0x1D505 |
            0x1D507..=0x1D50A | 0x1D50D..=0x1D514 | 0x1D516..=0x1D51C | 0x1D51E..=0x1D539 | 0x1D53B..=0x1D53E |
            0x1D540..=0x1D544 | 0x1D546 | 0x1D54A..=0x1D550 | 0x1D552..=0x1D6A5 | 0x1D6A8..=0x1D6C0 |
            0x1D6C2..=0x1D6DA | 0x1D6DC..=0x1D6FA | 0x1D6FC..=0x1D714 | 0x1D716..=0x1D734 | 0x1D736..=0x1D74E |
            0x1D750..=0x1D76E | 0x1D770..=0x1D788 | 0x1D78A..=0x1D7A8 | 0x1D7AA..=0x1D7C2 | 0x1D7C4..=0x1D7CB |
            0x1DF00..=0x1DF1E | 0x1DF25..=0x1DF2A | 0x1E030..=0x1E06D | 0x1E100..=0x1E12C | 0x1E137..=0x1E13D |
            0x1E14E | 0x1E290..=0x1E2AD | 0x1E2C0..=0x1E2EB | 0x1E4D0..=0x1E4EB | 0x1E5D0..=0x1E5ED | 0x1E5F0 |
            0x1E6C0..=0x1E6DE | 0x1E6E0..=0x1E6E2 | 0x1E6E4..=0x1E6E5 | 0x1E6E7..=0x1E6ED | 0x1E6F0..=0x1E6F4 |
            0x1E6FE..=0x1E6FF | 0x1E7E0..=0x1E7E6 | 0x1E7E8..=0x1E7EB | 0x1E7ED..=0x1E7EE | 0x1E7F0..=0x1E7FE |
            0x1E800..=0x1E8C4 | 0x1E900..=0x1E943 | 0x1E94B | 0x1EE00..=0x1EE03 | 0x1EE05..=0x1EE1F |
            0x1EE21..=0x1EE22 | 0x1EE24 | 0x1EE27 | 0x1EE29..=0x1EE32 | 0x1EE34..=0x1EE37 | 0x1EE39 | 0x1EE3B |
            0x1EE42 | 0x1EE47 | 0x1EE49 | 0x1EE4B | 0x1EE4D..=0x1EE4F | 0x1EE51..=0x1EE52 | 0x1EE54 | 0x1EE57 |
            0x1EE59 | 0x1EE5B | 0x1EE5D | 0x1EE5F | 0x1EE61..=0x1EE62 | 0x1EE64 | 0x1EE67..=0x1EE6A |
            0x1EE6C..=0x1EE72 | 0x1EE74..=0x1EE77 | 0x1EE79..=0x1EE7C | 0x1EE7E | 0x1EE80..=0x1EE89 |
            0x1EE8B..=0x1EE9B | 0x1EEA1..=0x1EEA3 | 0x1EEA5..=0x1EEA9 | 0x1EEAB..=0x1EEBB | 0x20000..=0x2A6DF |
            0x2A700..=0x2B81D | 0x2B820..=0x2CEAD | 0x2CEB0..=0x2EBE0 | 0x2EBF0..=0x2EE5D | 0x2F800..=0x2FA1D |
            0x30000..=0x3134A | 0x31350..=0x33479) } else { pruv_unicode_is_letter_wide(v) } }
#[inline(never)] fn pruv_unicode_is_letter_wide(v: u32) -> bool { matches!(v, 0x41..=0x5A | 0x61..=0x7A | 0xAA | 0xB5 | 0xBA | 0xC0..=0xD6 | 0xD8..=0xF6 | 0xF8..=0x2C1 | 0x2C6..=0x2D1
            | 0x2E0..=0x2E4 | 0x2EC | 0x2EE | 0x370..=0x374 | 0x376..=0x377 | 0x37A..=0x37D | 0x37F | 0x386 |
            0x388..=0x38A | 0x38C | 0x38E..=0x3A1 | 0x3A3..=0x3F5 | 0x3F7..=0x481 | 0x48A..=0x52F | 0x531..=0x556 |
            0x559 | 0x560..=0x588 | 0x5D0..=0x5EA | 0x5EF..=0x5F2 | 0x620..=0x64A | 0x66E..=0x66F | 0x671..=0x6D3 |
            0x6D5 | 0x6E5..=0x6E6 | 0x6EE..=0x6EF | 0x6FA..=0x6FC | 0x6FF | 0x710 | 0x712..=0x72F | 0x74D..=0x7A5 |
            0x7B1 | 0x7CA..=0x7EA | 0x7F4..=0x7F5 | 0x7FA | 0x800..=0x815 | 0x81A | 0x824 | 0x828 | 0x840..=0x858 |
            0x860..=0x86A | 0x870..=0x887 | 0x889..=0x88F | 0x8A0..=0x8C9 | 0x904..=0x939 | 0x93D | 0x950 |
            0x958..=0x961 | 0x971..=0x980 | 0x985..=0x98C | 0x98F..=0x990 | 0x993..=0x9A8 | 0x9AA..=0x9B0 | 0x9B2 |
            0x9B6..=0x9B9 | 0x9BD | 0x9CE | 0x9DC..=0x9DD | 0x9DF..=0x9E1 | 0x9F0..=0x9F1 | 0x9FC | 0xA05..=0xA0A |
            0xA0F..=0xA10 | 0xA13..=0xA28 | 0xA2A..=0xA30 | 0xA32..=0xA33 | 0xA35..=0xA36 | 0xA38..=0xA39 |
            0xA59..=0xA5C | 0xA5E | 0xA72..=0xA74 | 0xA85..=0xA8D | 0xA8F..=0xA91 | 0xA93..=0xAA8 | 0xAAA..=0xAB0 |
            0xAB2..=0xAB3 | 0xAB5..=0xAB9 | 0xABD | 0xAD0 | 0xAE0..=0xAE1 | 0xAF9 | 0xB05..=0xB0C | 0xB0F..=0xB10 |
            0xB13..=0xB28 | 0xB2A..=0xB30 | 0xB32..=0xB33 | 0xB35..=0xB39 | 0xB3D | 0xB5C..=0xB5D | 0xB5F..=0xB61 |
            0xB71 | 0xB83 | 0xB85..=0xB8A | 0xB8E..=0xB90 | 0xB92..=0xB95 | 0xB99..=0xB9A | 0xB9C | 0xB9E..=0xB9F |
            0xBA3..=0xBA4 | 0xBA8..=0xBAA | 0xBAE..=0xBB9 | 0xBD0 | 0xC05..=0xC0C | 0xC0E..=0xC10 | 0xC12..=0xC28 |
            0xC2A..=0xC39 | 0xC3D | 0xC58..=0xC5A | 0xC5C..=0xC5D | 0xC60..=0xC61 | 0xC80 | 0xC85..=0xC8C |
            0xC8E..=0xC90 | 0xC92..=0xCA8 | 0xCAA..=0xCB3 | 0xCB5..=0xCB9 | 0xCBD | 0xCDC..=0xCDE | 0xCE0..=0xCE1 |
            0xCF1..=0xCF2 | 0xD04..=0xD0C | 0xD0E..=0xD10 | 0xD12..=0xD3A | 0xD3D | 0xD4E | 0xD54..=0xD56 |
            0xD5F..=0xD61 | 0xD7A..=0xD7F | 0xD85..=0xD96 | 0xD9A..=0xDB1 | 0xDB3..=0xDBB | 0xDBD | 0xDC0..=0xDC6 |
            0xE01..=0xE30 | 0xE32..=0xE33 | 0xE40..=0xE46 | 0xE81..=0xE82 | 0xE84 | 0xE86..=0xE8A | 0xE8C..=0xEA3 |
            0xEA5 | 0xEA7..=0xEB0 | 0xEB2..=0xEB3 | 0xEBD | 0xEC0..=0xEC4 | 0xEC6 | 0xEDC..=0xEDF | 0xF00 |
            0xF40..=0xF47 | 0xF49..=0xF6C | 0xF88..=0xF8C | 0x1000..=0x102A | 0x103F | 0x1050..=0x1055 |
            0x105A..=0x105D | 0x1061 | 0x1065..=0x1066 | 0x106E..=0x1070 | 0x1075..=0x1081 | 0x108E | 0x10A0..=0x10C5
            | 0x10C7 | 0x10CD | 0x10D0..=0x10FA | 0x10FC..=0x1248 | 0x124A..=0x124D | 0x1250..=0x1256 | 0x1258 |
            0x125A..=0x125D | 0x1260..=0x1288 | 0x128A..=0x128D | 0x1290..=0x12B0 | 0x12B2..=0x12B5 | 0x12B8..=0x12BE
            | 0x12C0 | 0x12C2..=0x12C5 | 0x12C8..=0x12D6 | 0x12D8..=0x1310 | 0x1312..=0x1315 | 0x1318..=0x135A |
            0x1380..=0x138F | 0x13A0..=0x13F5 | 0x13F8..=0x13FD | 0x1401..=0x166C | 0x166F..=0x167F | 0x1681..=0x169A
            | 0x16A0..=0x16EA | 0x16F1..=0x16F8 | 0x1700..=0x1711 | 0x171F..=0x1731 | 0x1740..=0x1751 |
            0x1760..=0x176C | 0x176E..=0x1770 | 0x1780..=0x17B3 | 0x17D7 | 0x17DC | 0x1820..=0x1878 | 0x1880..=0x1884
            | 0x1887..=0x18A8 | 0x18AA | 0x18B0..=0x18F5 | 0x1900..=0x191E | 0x1950..=0x196D | 0x1970..=0x1974 |
            0x1980..=0x19AB | 0x19B0..=0x19C9 | 0x1A00..=0x1A16 | 0x1A20..=0x1A54 | 0x1AA7 | 0x1B05..=0x1B33 |
            0x1B45..=0x1B4C | 0x1B83..=0x1BA0 | 0x1BAE..=0x1BAF | 0x1BBA..=0x1BE5 | 0x1C00..=0x1C23 | 0x1C4D..=0x1C4F
            | 0x1C5A..=0x1C7D | 0x1C80..=0x1C8A | 0x1C90..=0x1CBA | 0x1CBD..=0x1CBF | 0x1CE9..=0x1CEC |
            0x1CEE..=0x1CF3 | 0x1CF5..=0x1CF6 | 0x1CFA | 0x1D00..=0x1DBF | 0x1E00..=0x1F15 | 0x1F18..=0x1F1D |
            0x1F20..=0x1F45 | 0x1F48..=0x1F4D | 0x1F50..=0x1F57 | 0x1F59 | 0x1F5B | 0x1F5D | 0x1F5F..=0x1F7D |
            0x1F80..=0x1FB4 | 0x1FB6..=0x1FBC | 0x1FBE | 0x1FC2..=0x1FC4 | 0x1FC6..=0x1FCC | 0x1FD0..=0x1FD3 |
            0x1FD6..=0x1FDB | 0x1FE0..=0x1FEC | 0x1FF2..=0x1FF4 | 0x1FF6..=0x1FFC | 0x2071 | 0x207F | 0x2090..=0x209C
            | 0x2102 | 0x2107 | 0x210A..=0x2113 | 0x2115 | 0x2119..=0x211D | 0x2124 | 0x2126 | 0x2128 |
            0x212A..=0x212D | 0x212F..=0x2139 | 0x213C..=0x213F | 0x2145..=0x2149 | 0x214E | 0x2183..=0x2184 |
            0x2C00..=0x2CE4 | 0x2CEB..=0x2CEE | 0x2CF2..=0x2CF3 | 0x2D00..=0x2D25 | 0x2D27 | 0x2D2D | 0x2D30..=0x2D67
            | 0x2D6F | 0x2D80..=0x2D96 | 0x2DA0..=0x2DA6 | 0x2DA8..=0x2DAE | 0x2DB0..=0x2DB6 | 0x2DB8..=0x2DBE |
            0x2DC0..=0x2DC6 | 0x2DC8..=0x2DCE | 0x2DD0..=0x2DD6 | 0x2DD8..=0x2DDE | 0x2E2F | 0x3005..=0x3006 |
            0x3031..=0x3035 | 0x303B..=0x303C | 0x3041..=0x3096 | 0x309D..=0x309F | 0x30A1..=0x30FA | 0x30FC..=0x30FF
            | 0x3105..=0x312F | 0x3131..=0x318E | 0x31A0..=0x31BF | 0x31F0..=0x31FF | 0x3400..=0x4DBF |
            0x4E00..=0xA48C | 0xA4D0..=0xA4FD | 0xA500..=0xA60C | 0xA610..=0xA61F | 0xA62A..=0xA62B | 0xA640..=0xA66E
            | 0xA67F..=0xA69D | 0xA6A0..=0xA6E5 | 0xA717..=0xA71F | 0xA722..=0xA788 | 0xA78B..=0xA7DC |
            0xA7F1..=0xA801 | 0xA803..=0xA805 | 0xA807..=0xA80A | 0xA80C..=0xA822 | 0xA840..=0xA873 | 0xA882..=0xA8B3
            | 0xA8F2..=0xA8F7 | 0xA8FB | 0xA8FD..=0xA8FE | 0xA90A..=0xA925 | 0xA930..=0xA946 | 0xA960..=0xA97C |
            0xA984..=0xA9B2 | 0xA9CF | 0xA9E0..=0xA9E4 | 0xA9E6..=0xA9EF | 0xA9FA..=0xA9FE | 0xAA00..=0xAA28 |
            0xAA40..=0xAA42 | 0xAA44..=0xAA4B | 0xAA60..=0xAA76 | 0xAA7A | 0xAA7E..=0xAAAF | 0xAAB1 | 0xAAB5..=0xAAB6
            | 0xAAB9..=0xAABD | 0xAAC0 | 0xAAC2 | 0xAADB..=0xAADD | 0xAAE0..=0xAAEA | 0xAAF2..=0xAAF4 |
            0xAB01..=0xAB06 | 0xAB09..=0xAB0E | 0xAB11..=0xAB16 | 0xAB20..=0xAB26 | 0xAB28..=0xAB2E | 0xAB30..=0xAB5A
            | 0xAB5C..=0xAB69 | 0xAB70..=0xABE2 | 0xAC00..=0xD7A3 | 0xD7B0..=0xD7C6 | 0xD7CB..=0xD7FB |
            0xF900..=0xFA6D | 0xFA70..=0xFAD9 | 0xFB00..=0xFB06 | 0xFB13..=0xFB17 | 0xFB1D | 0xFB1F..=0xFB28 |
            0xFB2A..=0xFB36 | 0xFB38..=0xFB3C | 0xFB3E | 0xFB40..=0xFB41 | 0xFB43..=0xFB44 | 0xFB46..=0xFBB1 |
            0xFBD3..=0xFD3D | 0xFD50..=0xFD8F | 0xFD92..=0xFDC7 | 0xFDF0..=0xFDFB | 0xFE70..=0xFE74 | 0xFE76..=0xFEFC
            | 0xFF21..=0xFF3A | 0xFF41..=0xFF5A | 0xFF66..=0xFFBE | 0xFFC2..=0xFFC7 | 0xFFCA..=0xFFCF |
            0xFFD2..=0xFFD7 | 0xFFDA..=0xFFDC | 0x10000..=0x1000B | 0x1000D..=0x10026 | 0x10028..=0x1003A |
            0x1003C..=0x1003D | 0x1003F..=0x1004D | 0x10050..=0x1005D | 0x10080..=0x100FA | 0x10280..=0x1029C |
            0x102A0..=0x102D0 | 0x10300..=0x1031F | 0x1032D..=0x10340 | 0x10342..=0x10349 | 0x10350..=0x10375 |
            0x10380..=0x1039D | 0x103A0..=0x103C3 | 0x103C8..=0x103CF | 0x10400..=0x1049D | 0x104B0..=0x104D3 |
            0x104D8..=0x104FB | 0x10500..=0x10527 | 0x10530..=0x10563 | 0x10570..=0x1057A | 0x1057C..=0x1058A |
            0x1058C..=0x10592 | 0x10594..=0x10595 | 0x10597..=0x105A1 | 0x105A3..=0x105B1 | 0x105B3..=0x105B9 |
            0x105BB..=0x105BC | 0x105C0..=0x105F3 | 0x10600..=0x10736 | 0x10740..=0x10755 | 0x10760..=0x10767 |
            0x10780..=0x10785 | 0x10787..=0x107B0 | 0x107B2..=0x107BA | 0x10800..=0x10805 | 0x10808 |
            0x1080A..=0x10835 | 0x10837..=0x10838 | 0x1083C | 0x1083F..=0x10855 | 0x10860..=0x10876 |
            0x10880..=0x1089E | 0x108E0..=0x108F2 | 0x108F4..=0x108F5 | 0x10900..=0x10915 | 0x10920..=0x10939 |
            0x10940..=0x10959 | 0x10980..=0x109B7 | 0x109BE..=0x109BF | 0x10A00 | 0x10A10..=0x10A13 |
            0x10A15..=0x10A17 | 0x10A19..=0x10A35 | 0x10A60..=0x10A7C | 0x10A80..=0x10A9C | 0x10AC0..=0x10AC7 |
            0x10AC9..=0x10AE4 | 0x10B00..=0x10B35 | 0x10B40..=0x10B55 | 0x10B60..=0x10B72 | 0x10B80..=0x10B91 |
            0x10C00..=0x10C48 | 0x10C80..=0x10CB2 | 0x10CC0..=0x10CF2 | 0x10D00..=0x10D23 | 0x10D4A..=0x10D65 |
            0x10D6F..=0x10D85 | 0x10E80..=0x10EA9 | 0x10EB0..=0x10EB1 | 0x10EC2..=0x10EC7 | 0x10F00..=0x10F1C |
            0x10F27 | 0x10F30..=0x10F45 | 0x10F70..=0x10F81 | 0x10FB0..=0x10FC4 | 0x10FE0..=0x10FF6 |
            0x11003..=0x11037 | 0x11071..=0x11072 | 0x11075 | 0x11083..=0x110AF | 0x110D0..=0x110E8 |
            0x11103..=0x11126 | 0x11144 | 0x11147 | 0x11150..=0x11172 | 0x11176 | 0x11183..=0x111B2 |
            0x111C1..=0x111C4 | 0x111DA | 0x111DC | 0x11200..=0x11211 | 0x11213..=0x1122B | 0x1123F..=0x11240 |
            0x11280..=0x11286 | 0x11288 | 0x1128A..=0x1128D | 0x1128F..=0x1129D | 0x1129F..=0x112A8 |
            0x112B0..=0x112DE | 0x11305..=0x1130C | 0x1130F..=0x11310 | 0x11313..=0x11328 | 0x1132A..=0x11330 |
            0x11332..=0x11333 | 0x11335..=0x11339 | 0x1133D | 0x11350 | 0x1135D..=0x11361 | 0x11380..=0x11389 |
            0x1138B | 0x1138E | 0x11390..=0x113B5 | 0x113B7 | 0x113D1 | 0x113D3 | 0x11400..=0x11434 |
            0x11447..=0x1144A | 0x1145F..=0x11461 | 0x11480..=0x114AF | 0x114C4..=0x114C5 | 0x114C7 |
            0x11580..=0x115AE | 0x115D8..=0x115DB | 0x11600..=0x1162F | 0x11644 | 0x11680..=0x116AA | 0x116B8 |
            0x11700..=0x1171A | 0x11740..=0x11746 | 0x11800..=0x1182B | 0x118A0..=0x118DF | 0x118FF..=0x11906 |
            0x11909 | 0x1190C..=0x11913 | 0x11915..=0x11916 | 0x11918..=0x1192F | 0x1193F | 0x11941 |
            0x119A0..=0x119A7 | 0x119AA..=0x119D0 | 0x119E1 | 0x119E3 | 0x11A00 | 0x11A0B..=0x11A32 | 0x11A3A |
            0x11A50 | 0x11A5C..=0x11A89 | 0x11A9D | 0x11AB0..=0x11AF8 | 0x11BC0..=0x11BE0 | 0x11C00..=0x11C08 |
            0x11C0A..=0x11C2E | 0x11C40 | 0x11C72..=0x11C8F | 0x11D00..=0x11D06 | 0x11D08..=0x11D09 |
            0x11D0B..=0x11D30 | 0x11D46 | 0x11D60..=0x11D65 | 0x11D67..=0x11D68 | 0x11D6A..=0x11D89 | 0x11D98 |
            0x11DB0..=0x11DDB | 0x11EE0..=0x11EF2 | 0x11F02 | 0x11F04..=0x11F10 | 0x11F12..=0x11F33 | 0x11FB0 |
            0x12000..=0x12399 | 0x12480..=0x12543 | 0x12F90..=0x12FF0 | 0x13000..=0x1342F | 0x13441..=0x13446 |
            0x13460..=0x143FA | 0x14400..=0x14646 | 0x16100..=0x1611D | 0x16800..=0x16A38 | 0x16A40..=0x16A5E |
            0x16A70..=0x16ABE | 0x16AD0..=0x16AED | 0x16B00..=0x16B2F | 0x16B40..=0x16B43 | 0x16B63..=0x16B77 |
            0x16B7D..=0x16B8F | 0x16D40..=0x16D6C | 0x16E40..=0x16E7F | 0x16EA0..=0x16EB8 | 0x16EBB..=0x16ED3 |
            0x16F00..=0x16F4A | 0x16F50 | 0x16F93..=0x16F9F | 0x16FE0..=0x16FE1 | 0x16FE3 | 0x16FF2..=0x16FF3 |
            0x17000..=0x18CD5 | 0x18CFF..=0x18D1E | 0x18D80..=0x18DF2 | 0x1AFF0..=0x1AFF3 | 0x1AFF5..=0x1AFFB |
            0x1AFFD..=0x1AFFE | 0x1B000..=0x1B122 | 0x1B132 | 0x1B150..=0x1B152 | 0x1B155 | 0x1B164..=0x1B167 |
            0x1B170..=0x1B2FB | 0x1BC00..=0x1BC6A | 0x1BC70..=0x1BC7C | 0x1BC80..=0x1BC88 | 0x1BC90..=0x1BC99 |
            0x1D400..=0x1D454 | 0x1D456..=0x1D49C | 0x1D49E..=0x1D49F | 0x1D4A2 | 0x1D4A5..=0x1D4A6 |
            0x1D4A9..=0x1D4AC | 0x1D4AE..=0x1D4B9 | 0x1D4BB | 0x1D4BD..=0x1D4C3 | 0x1D4C5..=0x1D505 |
            0x1D507..=0x1D50A | 0x1D50D..=0x1D514 | 0x1D516..=0x1D51C | 0x1D51E..=0x1D539 | 0x1D53B..=0x1D53E |
            0x1D540..=0x1D544 | 0x1D546 | 0x1D54A..=0x1D550 | 0x1D552..=0x1D6A5 | 0x1D6A8..=0x1D6C0 |
            0x1D6C2..=0x1D6DA | 0x1D6DC..=0x1D6FA | 0x1D6FC..=0x1D714 | 0x1D716..=0x1D734 | 0x1D736..=0x1D74E |
            0x1D750..=0x1D76E | 0x1D770..=0x1D788 | 0x1D78A..=0x1D7A8 | 0x1D7AA..=0x1D7C2 | 0x1D7C4..=0x1D7CB |
            0x1DF00..=0x1DF1E | 0x1DF25..=0x1DF2A | 0x1E030..=0x1E06D | 0x1E100..=0x1E12C | 0x1E137..=0x1E13D |
            0x1E14E | 0x1E290..=0x1E2AD | 0x1E2C0..=0x1E2EB | 0x1E4D0..=0x1E4EB | 0x1E5D0..=0x1E5ED | 0x1E5F0 |
            0x1E6C0..=0x1E6DE | 0x1E6E0..=0x1E6E2 | 0x1E6E4..=0x1E6E5 | 0x1E6E7..=0x1E6ED | 0x1E6F0..=0x1E6F4 |
            0x1E6FE..=0x1E6FF | 0x1E7E0..=0x1E7E6 | 0x1E7E8..=0x1E7EB | 0x1E7ED..=0x1E7EE | 0x1E7F0..=0x1E7FE |
            0x1E800..=0x1E8C4 | 0x1E900..=0x1E943 | 0x1E94B | 0x1EE00..=0x1EE03 | 0x1EE05..=0x1EE1F |
            0x1EE21..=0x1EE22 | 0x1EE24 | 0x1EE27 | 0x1EE29..=0x1EE32 | 0x1EE34..=0x1EE37 | 0x1EE39 | 0x1EE3B |
            0x1EE42 | 0x1EE47 | 0x1EE49 | 0x1EE4B | 0x1EE4D..=0x1EE4F | 0x1EE51..=0x1EE52 | 0x1EE54 | 0x1EE57 |
            0x1EE59 | 0x1EE5B | 0x1EE5D | 0x1EE5F | 0x1EE61..=0x1EE62 | 0x1EE64 | 0x1EE67..=0x1EE6A |
            0x1EE6C..=0x1EE72 | 0x1EE74..=0x1EE77 | 0x1EE79..=0x1EE7C | 0x1EE7E | 0x1EE80..=0x1EE89 |
            0x1EE8B..=0x1EE9B | 0x1EEA1..=0x1EEA3 | 0x1EEA5..=0x1EEA9 | 0x1EEAB..=0x1EEBB | 0x20000..=0x2A6DF |
            0x2A700..=0x2B81D | 0x2B820..=0x2CEAD | 0x2CEB0..=0x2EBE0 | 0x2EBF0..=0x2EE5D | 0x2F800..=0x2FA1D |
            0x30000..=0x3134A | 0x31350..=0x33479) }
#[inline(always)] fn pruv_unicode_is_katakana(c: char) -> bool { let v = c as u32; if v < 0x80 { matches!(v, 0x30A1..=0x30FA | 0x30FD..=0x30FF | 0x31F0..=0x31FF | 0x32D0..=0x32FE | 0x3300..=0x3357 | 0xFF66..=0xFF6F
            | 0xFF71..=0xFF9D | 0x1AFF0..=0x1AFF3 | 0x1AFF5..=0x1AFFB | 0x1AFFD..=0x1AFFE | 0x1B000 |
            0x1B120..=0x1B122 | 0x1B155 | 0x1B164..=0x1B167) } else { pruv_unicode_is_katakana_wide(v) } }
#[inline(never)] fn pruv_unicode_is_katakana_wide(v: u32) -> bool { matches!(v, 0x30A1..=0x30FA | 0x30FD..=0x30FF | 0x31F0..=0x31FF | 0x32D0..=0x32FE | 0x3300..=0x3357 | 0xFF66..=0xFF6F
            | 0xFF71..=0xFF9D | 0x1AFF0..=0x1AFF3 | 0x1AFF5..=0x1AFFB | 0x1AFFD..=0x1AFFE | 0x1B000 |
            0x1B120..=0x1B122 | 0x1B155 | 0x1B164..=0x1B167) }
#[inline(always)] fn pruv_unicode_is_hiragana(c: char) -> bool { let v = c as u32; if v < 0x80 { matches!(v, 0x3041..=0x3096 | 0x309D..=0x309F | 0x1B001..=0x1B11F | 0x1B132 | 0x1B150..=0x1B152 | 0x1F200) } else { pruv_unicode_is_hiragana_wide(v) } }
#[inline(never)] fn pruv_unicode_is_hiragana_wide(v: u32) -> bool { matches!(v, 0x3041..=0x3096 | 0x309D..=0x309F | 0x1B001..=0x1B11F | 0x1B132 | 0x1B150..=0x1B152 | 0x1F200) }
#[inline(always)] fn pruv_unicode_is_hangul(c: char) -> bool { let v = c as u32; if v < 0x80 { matches!(v, 0x1100..=0x11FF | 0x302E..=0x302F | 0x3131..=0x318E | 0x3200..=0x321E | 0x3260..=0x327E
            | 0xA960..=0xA97C | 0xAC00..=0xD7A3 | 0xD7B0..=0xD7C6 | 0xD7CB..=0xD7FB | 0xFFA0..=0xFFBE
            | 0xFFC2..=0xFFC7 | 0xFFCA..=0xFFCF | 0xFFD2..=0xFFD7 | 0xFFDA..=0xFFDC) } else { pruv_unicode_is_hangul_wide(v) } }
#[inline(never)] fn pruv_unicode_is_hangul_wide(v: u32) -> bool { matches!(v, 0x1100..=0x11FF | 0x302E..=0x302F | 0x3131..=0x318E | 0x3200..=0x321E | 0x3260..=0x327E
            | 0xA960..=0xA97C | 0xAC00..=0xD7A3 | 0xD7B0..=0xD7C6 | 0xD7CB..=0xD7FB | 0xFFA0..=0xFFBE
            | 0xFFC2..=0xFFC7 | 0xFFCA..=0xFFCF | 0xFFD2..=0xFFD7 | 0xFFDA..=0xFFDC) }
#[inline(always)] fn pruv_unicode_is_han(c: char) -> bool { let v = c as u32; if v < 0x80 { matches!(v, 0x2E80..=0x2E99 | 0x2E9B..=0x2EF3 | 0x2F00..=0x2FD5 | 0x3005 | 0x3007 | 0x3021..=0x3029 | 0x3038..=0x303B
            | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFA6D | 0xFA70..=0xFAD9 | 0x16FE2..=0x16FE3 |
            0x16FF0..=0x16FF6 | 0x20000..=0x2A6DF | 0x2A700..=0x2B81D | 0x2B820..=0x2CEAD | 0x2CEB0..=0x2EBE0 |
            0x2EBF0..=0x2EE5D | 0x2F800..=0x2FA1D | 0x30000..=0x3134A | 0x31350..=0x33479) } else { pruv_unicode_is_han_wide(v) } }
#[inline(never)] fn pruv_unicode_is_han_wide(v: u32) -> bool { matches!(v, 0x2E80..=0x2E99 | 0x2E9B..=0x2EF3 | 0x2F00..=0x2FD5 | 0x3005 | 0x3007 | 0x3021..=0x3029 | 0x3038..=0x303B
            | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFA6D | 0xFA70..=0xFAD9 | 0x16FE2..=0x16FE3 |
            0x16FF0..=0x16FF6 | 0x20000..=0x2A6DF | 0x2A700..=0x2B81D | 0x2B820..=0x2CEAD | 0x2CEB0..=0x2EBE0 |
            0x2EBF0..=0x2EE5D | 0x2F800..=0x2FA1D | 0x30000..=0x3134A | 0x31350..=0x33479) }
// UNICODE LICENSE V3
//
// COPYRIGHT AND PERMISSION NOTICE
//
// Copyright © 1991-2026 Unicode, Inc.
//
// NOTICE TO USER: Carefully read the following legal agreement. BY
// DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
// SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
// TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
// DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.
//
// Permission is hereby granted, free of charge, to any person obtaining a
// copy of data files and any associated documentation (the "Data Files") or
// software and any associated documentation (the "Software") to deal in the
// Data Files or Software without restriction, including without limitation
// the rights to use, copy, modify, merge, publish, distribute, and/or sell
// copies of the Data Files or Software, and to permit persons to whom the
// Data Files or Software are furnished to do so, provided that either (a)
// this copyright and permission notice appear with all copies of the Data
// Files or Software, or (b) this copyright and permission notice appear in
// associated Documentation.
//
// THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
// KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
// MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
// THIRD PARTY RIGHTS.
//
// IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
// BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
// OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
// WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
// ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
// FILES OR SOFTWARE.
//
// Except as contained in this notice, the name of a copyright holder shall
// not be used in advertising or otherwise to promote the sale, use or other
// dealings in these Data Files or Software without prior written
// authorization of the copyright holder.
#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_m_f_1_7_stopped() -> bool {
    return false;
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline]
fn pruv_m_f_1_6_record(idx: &mut pruv_m_t_1_5_Index, doc: u32, token: &str) {
    match pruv_g6_map_get__boxed_str__i__n2_Fx_0(&(idx.ids), token) {
        Some(id) => {
            match idx.terms.get_mut(<usize as ::std::convert::TryFrom<i64>>::try_from(id).unwrap_or(usize::MAX)) {
                Some(slot) => {
                    match slot {
                        pruv_m_t_1_4_Term::One(first, freq) => {
                            let first: u32 = *first;
                            let freq: u32 = *freq;
                            if (first == doc) {
                                if (freq < 4294967295u32) {
                                    *slot = pruv_m_t_1_4_Term::One(first, (freq + 1u32));
                                } else {
                                    idx.full = true;
                                }
                            } else {
                                let mut v: ::std::vec::Vec<u32> = ::std::vec::Vec::<u32>::with_capacity(4usize);
                                v.push(first);
                                v.push(freq);
                                v.push(doc);
                                v.push(1u32);
                                *slot = pruv_m_t_1_4_Term::Many(v);
                            }
                        }
                        pruv_m_t_1_4_Term::Many(pairs) => {
                            let n: i64 = (pairs.len() as i64);
                            if (n < 2i64) {
                                idx.full = true;
                                return;
                            }
                            if ((unsafe { *(pairs).get_unchecked(((n - 2i64)) as usize) }) == doc) {
                                let freq: u32 = (unsafe { *(pairs).get_unchecked(((n - 1i64)) as usize) });
                                if (freq < 4294967295u32) {
                                    { let pruv_i: usize = ((n - 1i64)) as usize; let pruv_x: u32 = (freq + 1u32); unsafe { *pairs.get_unchecked_mut(pruv_i) = pruv_x; } }
                                } else {
                                    idx.full = true;
                                }
                            } else {
                                if (n > 1099511627774i64) {
                                    idx.full = true;
                                    return;
                                }
                                pairs.push(doc);
                                pairs.push(1u32);
                            }
                        }
                    }
                }
                None => {
                }
            }
        }
        None => {
            let pos: i64 = (idx.terms.len() as i64);
            if ((pos >= 1099511627776i64) || ((idx.ids.len() as i64) >= 1099511627776i64)) {
                idx.full = true;
                return;
            }
            let _ = idx.ids.insert((pruv_g6_string_from(token)).into_boxed_str(), pos);
            idx.terms.push(pruv_m_t_1_4_Term::One(doc, 1u32));
        }
    }
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_m_f_1_11_array_index(s: &str) -> i64 {
    if (((s.len() as i64) == 0i64) || ((s.len() as i64) > 10i64)) {
        return (-1i64);
    }
    if (((((unsafe { *s.as_bytes().get_unchecked((0i64) as usize) }) as i64) < 48i64) || (((unsafe { *s.as_bytes().get_unchecked((0i64) as usize) }) as i64) > 57i64)) || (((s.len() as i64) > 1i64) && (((unsafe { *s.as_bytes().get_unchecked((0i64) as usize) }) as i64) == 48i64))) {
        return (-1i64);
    }
    if let Some(n) = pruv_g6_str_parse_i64(s) {
        if ((n >= 0i64) && (n < 4294967295i64)) {
            return n;
        }
    }
    return (-1i64);
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_m_f_1_4_kind(c: char) -> i64 {
    let cp: i64 = (c as i64);
    if (cp < 128i64) {
        if ((((cp >= 97i64) && (cp <= 122i64)) || ((cp >= 48i64) && (cp <= 57i64))) || ((cp >= 65i64) && (cp <= 90i64))) {
            return 1i64;
        }
        return 0i64;
    }
    if ((cp >= 44032i64) && (cp <= 55203i64)) {
        return 2i64;
    }
    if ((!pruv_unicode_is_letter(c)) && (!(c).is_numeric())) {
        return 0i64;
    }
    if (((pruv_unicode_is_hangul(c) || pruv_unicode_is_han(c)) || pruv_unicode_is_hiragana(c)) || pruv_unicode_is_katakana(c)) {
        return 2i64;
    }
    return 1i64;
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline]
fn pruv_m_f_1_3_run__pruv_body(idx: &mut pruv_m_t_1_5_Index, doc: u32, s: &str, group: i64, count: i64) -> i64 {
    if (group == 0i64) {
        return 0i64;
    }
    if ((group == 1i64) || (count <= 2i64)) {
        pruv_m_f_1_6_record(idx, doc, s);
        return 1i64;
    }
    let mut n: i64 = (count - 1i64);
    if (count <= 8i64) {
        pruv_m_f_1_6_record(idx, doc, s);
        n = count;
    }
    let mut prev: i64 = 0i64;
    let mut last: i64 = 0i64;
    for (i, c) in s.char_indices() {
        let i = i as i64;
        if (last > 0i64) {
            pruv_m_f_1_6_record(idx, doc, unsafe { (s).get_unchecked(((prev) as usize)..((i) as usize)) });
        }
        prev = last;
        last = i;
    }
    pruv_m_f_1_6_record(idx, doc, unsafe { (s).get_unchecked(((prev) as usize)..(((s.len() as i64)) as usize)) });
    return n;
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_m_f_1_8_document(idx: &mut pruv_m_t_1_5_Index, doc: u32, text: &str) -> i64 {
    let lower: ::std::string::String = { let pruv_out = (text).to_lowercase(); if pruv_out.len() as u64 > (1u64 << 40) { panic!("pruv: invalid representation: string length exceeds 2^40") } pruv_out };
    let s: ::std::string::String = pruv_g6_string_into_str(lower);
    let mut group: i64 = 0i64;
    let mut start: i64 = 0i64;
    let mut count: i64 = 0i64;
    let mut n: i64 = 0i64;
    for (i, c) in s.char_indices() {
        let i = i as i64;
        let next: i64 = pruv_m_f_1_4_kind(c);
        if (next != group) {
            n = (n + pruv_m_f_1_3_run__pruv_body(idx, doc, unsafe { (&s).get_unchecked(((start) as usize)..((i) as usize)) }, group, count));
            start = i;
            count = 0i64;
            group = next;
        }
        count = (count + 1i64);
    }
    return (n + pruv_m_f_1_3_run__pruv_body(idx, doc, unsafe { (&s).get_unchecked(((start) as usize)..(((s.len() as i64)) as usize)) }, group, count));
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_m_f_1_11_numeric_key(x: pruv_m_t_1_7_Numeric) -> i64 {
    return x.key;
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline]
fn pruv_m_f_1_10_write_term(out: &mut ::std::string::String, name: &str, key: i64, t: &pruv_m_t_1_4_Term, comma: bool) -> bool {
    if (((out.len() as i64) + (name.len() as i64)) > 1099511627676i64) {
        return false;
    }
    if comma {
        out.push_str(",");
    }
    out.push_str("\u{22}");
    if (key >= 0i64) {
        { let pruv_x: i64 = key; let mut pruv_v: u64 = pruv_x.unsigned_abs(); let mut pruv_b: [u8; 20] = [b'0'; 20]; let mut pruv_k: usize = 20; loop { pruv_k -= 1; pruv_b[pruv_k] = b'0' + (pruv_v % 10) as u8; pruv_v /= 10; if pruv_v == 0 { break; } } if pruv_x < 0 { out.push('-'); } out.push_str(unsafe { ::std::str::from_utf8_unchecked(&pruv_b[pruv_k..]) }); }
    } else {
        out.push_str(name);
    }
    out.push_str("\u{22}:[");
    match t {
        pruv_m_t_1_4_Term::One(d, f) => {
            let d: u32 = *d;
            let f: u32 = *f;
            { let pruv_x: i64 = (d as i64); let mut pruv_v: u64 = pruv_x.unsigned_abs(); let mut pruv_b: [u8; 20] = [b'0'; 20]; let mut pruv_k: usize = 20; loop { pruv_k -= 1; pruv_b[pruv_k] = b'0' + (pruv_v % 10) as u8; pruv_v /= 10; if pruv_v == 0 { break; } } if pruv_x < 0 { out.push('-'); } out.push_str(unsafe { ::std::str::from_utf8_unchecked(&pruv_b[pruv_k..]) }); }
            out.push_str(",");
            { let pruv_x: i64 = (f as i64); let mut pruv_v: u64 = pruv_x.unsigned_abs(); let mut pruv_b: [u8; 20] = [b'0'; 20]; let mut pruv_k: usize = 20; loop { pruv_k -= 1; pruv_b[pruv_k] = b'0' + (pruv_v % 10) as u8; pruv_v /= 10; if pruv_v == 0 { break; } } if pruv_x < 0 { out.push('-'); } out.push_str(unsafe { ::std::str::from_utf8_unchecked(&pruv_b[pruv_k..]) }); }
        }
        pruv_m_t_1_4_Term::Many(pairs) => {
            let pairs: &::std::vec::Vec<u32> = pairs;
            for j in 0i64..(pairs.len() as i64) {
                if ((out.len() as i64) > 1099511627676i64) {
                    return false;
                }
                if (j > 0i64) {
                    out.push_str(",");
                }
                { let pruv_x: i64 = ((unsafe { *(pairs).get_unchecked((j) as usize) }) as i64); let mut pruv_v: u64 = pruv_x.unsigned_abs(); let mut pruv_b: [u8; 20] = [b'0'; 20]; let mut pruv_k: usize = 20; loop { pruv_k -= 1; pruv_b[pruv_k] = b'0' + (pruv_v % 10) as u8; pruv_v /= 10; if pruv_v == 0 { break; } } if pruv_x < 0 { out.push('-'); } out.push_str(unsafe { ::std::str::from_utf8_unchecked(&pruv_b[pruv_k..]) }); }
            }
        }
    }
    if ((out.len() as i64) >= 1099511627776i64) {
        return false;
    }
    out.push_str("]");
    return true;
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_m_f_1_11_empty_bytes() -> ::std::vec::Vec<u8> {
    let empty: ::std::string::String = ::std::string::String::from("");
    return (empty).into_bytes();
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn build_bytes__pruv_body(texts: &::std::vec::Vec<::std::string::String>) -> ::std::vec::Vec<u8> {
    let mut idx: pruv_m_t_1_5_Index = (pruv_m_t_1_5_Index { full: false, ids: pruv_g6_map_new__boxed_str__i__n2_Fx_0(), terms: pruv_g6_vec_new__n8_1_4_Term_0() });
    let mut lens: ::std::vec::Vec<u32> = ::std::vec::Vec::<u32>::with_capacity(texts.len());
    let mut total: i64 = 0i64;
    for doc in 0i64..(texts.len() as i64) {
        if (((doc % 16i64) == 0i64) && pruv_m_f_1_7_stopped()) {
            return pruv_m_f_1_11_empty_bytes();
        }
        let n: i64 = pruv_m_f_1_8_document(&mut idx, (doc as u32), (match (unsafe { (texts).get_unchecked((doc) as usize) }.as_str()) { pruv_e => { if (pruv_e.len() as u64) > (1u64 << 40) { panic!("pruv: invalid representation: {} (str length)", pruv_e.len()); } pruv_e } }));
        if (n > 4294967295i64) {
            return pruv_m_f_1_11_empty_bytes();
        }
        lens.push((n as u32));
        total = (total + n);
    }
    if idx.full {
        return pruv_m_f_1_11_empty_bytes();
    }
    let mut names: ::std::vec::Vec<::std::option::Option<::std::boxed::Box<str>>> = ::std::vec::Vec::<::std::option::Option<::std::boxed::Box<str>>>::with_capacity(idx.terms.len());
    for i in 0i64..(idx.terms.len() as i64) {
        if (((i % 1024i64) == 0i64) && pruv_m_f_1_7_stopped()) {
            return pruv_m_f_1_11_empty_bytes();
        }
        names.push(None::<::std::boxed::Box<str>>);
    }
    let mut numeric: ::std::vec::Vec<pruv_m_t_1_7_Numeric> = pruv_g6_vec_new__n11_1_7_Numeric_0();
    let mut capacity: i64 = (64i64 + (4i64 * (texts.len() as i64)));
    for (name, id) in idx.ids {
        if (((id % 1024i64) == 0i64) && pruv_m_f_1_7_stopped()) {
            { let pruv_v: bool = true; idx.full = pruv_v; }
        }
        if (((((!idx.full) && (id >= 0i64)) && (id < (idx.terms.len() as i64))) && (id < (names.len() as i64))) && ((numeric.len() as i64) < 1099511627776i64)) {
            let mut count: i64 = 2i64;
            match &((*unsafe { (idx.terms).get_unchecked((id) as usize) })) {
                pruv_m_t_1_4_Term::One(d, f) => {
                    let d: u32 = *d;
                    let f: u32 = *f;
                }
                pruv_m_t_1_4_Term::Many(values) => {
                    let values: &::std::vec::Vec<u32> = values;
                    count = (values.len() as i64);
                }
            }
            let add: i64 = (((name.len() as i64) + 5i64) + (4i64 * count));
            if ((capacity + add) <= 1099511627776i64) {
                capacity = (capacity + add);
            } else {
                { let pruv_v: bool = true; idx.full = pruv_v; }
            }
            let k: i64 = pruv_m_f_1_11_array_index((name).as_ref());
            if (k >= 0i64) {
                numeric.push((pruv_m_t_1_7_Numeric { key: k, id: id }));
            } else {
                { let pruv_i = (id) as usize; let pruv_x = Some::<::std::boxed::Box<str>>(name); ::std::mem::replace(unsafe { names.get_unchecked_mut(pruv_i) }, pruv_x) };
            }
        } else {
            { let pruv_v: bool = true; idx.full = pruv_v; }
        }
    }
    if idx.full {
        return pruv_m_f_1_11_empty_bytes();
    }
    (numeric).sort_unstable_by_key(|pruv_e| self::pruv_m_f_1_11_numeric_key(*pruv_e));
    let mut out: ::std::string::String = pruv_g6_string_with_capacity(capacity);
    out.push_str("{\u{22}v\u{22}:1,\u{22}count\u{22}:");
    { let pruv_x: i64 = (texts.len() as i64); let mut pruv_v: u64 = pruv_x.unsigned_abs(); let mut pruv_b: [u8; 20] = [b'0'; 20]; let mut pruv_k: usize = 20; loop { pruv_k -= 1; pruv_b[pruv_k] = b'0' + (pruv_v % 10) as u8; pruv_v /= 10; if pruv_v == 0 { break; } } if pruv_x < 0 { out.push('-'); } out.push_str(unsafe { ::std::str::from_utf8_unchecked(&pruv_b[pruv_k..]) }); }
    out.push_str(",\u{22}avg\u{22}:");
    if (total <= (texts.len() as i64)) {
        out.push_str("1");
    } else {
        out = pruv_g6_string_push_f64(out, (((total) as f64) / (((texts.len() as i64)) as f64)));
    }
    out.push_str(",\u{22}lens\u{22}:[");
    for i in 0i64..(lens.len() as i64) {
        if (i > 0i64) {
            out.push_str(",");
        }
        { let pruv_x: i64 = ((unsafe { *(lens).get_unchecked((i) as usize) }) as i64); let mut pruv_v: u64 = pruv_x.unsigned_abs(); let mut pruv_b: [u8; 20] = [b'0'; 20]; let mut pruv_k: usize = 20; loop { pruv_k -= 1; pruv_b[pruv_k] = b'0' + (pruv_v % 10) as u8; pruv_v /= 10; if pruv_v == 0 { break; } } if pruv_x < 0 { out.push('-'); } out.push_str(unsafe { ::std::str::from_utf8_unchecked(&pruv_b[pruv_k..]) }); }
    }
    out.push_str("],\u{22}terms\u{22}:{");
    let mut comma: bool = false;
    for &x in numeric.iter() {
        if (((x.id % 1024i64) == 0i64) && pruv_m_f_1_7_stopped()) {
            return pruv_m_f_1_11_empty_bytes();
        }
        if ((x.id < 0i64) || (x.id >= (idx.terms.len() as i64))) {
            return pruv_m_f_1_11_empty_bytes();
        }
        if (!pruv_m_f_1_10_write_term(&mut out, "", x.key, &((*unsafe { (idx.terms).get_unchecked((x.id) as usize) })), comma)) {
            return pruv_m_f_1_11_empty_bytes();
        }
        comma = true;
    }
    if ((names.len() as i64) != (idx.terms.len() as i64)) {
        return pruv_m_f_1_11_empty_bytes();
    }
    for j in 0i64..(idx.terms.len() as i64) {
        if (((j % 1024i64) == 0i64) && pruv_m_f_1_7_stopped()) {
            return pruv_m_f_1_11_empty_bytes();
        }
        match (*unsafe { (names).get_unchecked((j) as usize) }).as_deref() {
            Some(word) => {
                if (!pruv_m_f_1_10_write_term(&mut out, word, (-1i64), &((*unsafe { (idx.terms).get_unchecked((j) as usize) })), comma)) {
                    return pruv_m_f_1_11_empty_bytes();
                }
                comma = true;
            }
            None => {
            }
        }
    }
    if ((out.len() as i64) > 1099511627774i64) {
        return pruv_m_f_1_11_empty_bytes();
    }
    out.push_str("}}");
    let bytes: ::std::string::String = pruv_g6_string_into_str(out);
    return (bytes).into_bytes();
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline]
pub fn build_bytes(texts: &::std::vec::Vec<::std::string::String>) -> ::std::vec::Vec<u8> {
    if (texts.len() as u64) > (1u64 << 40) { panic!("pruv: invalid representation: {} (array length)", texts.len()); }
    if !(((texts.len() as i128) <= 1000000i128)) { panic!("{}", "pruv: requires violated: crate::build_bytes: (len(texts) <= 1000000)"); }
    build_bytes__pruv_body(texts)
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn pruv_m_f_1_3_cjk(n: i64) -> bool {
    return (if ((n >= 4352i64) && (n <= 4607i64)) { true } else { (if ((n >= 12352i64) && (n <= 12543i64)) { true } else { (if ((n >= 12592i64) && (n <= 12687i64)) { true } else { (if ((n >= 13312i64) && (n <= 19903i64)) { true } else { (if ((n >= 19968i64) && (n <= 40959i64)) { true } else { (if ((n >= 44032i64) && (n <= 55215i64)) { true } else { (if ((n >= 63744i64) && (n <= 64255i64)) { true } else { false }) }) }) }) }) }) });
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline(always)]
fn archive__pruv_body(s: &str) -> ::std::string::String {
    if ((s.len() as i64) > 33554432i64) {
        return pruv_g6_string_new();
    }
    let mut out: ::std::string::String = ::std::string::String::with_capacity(((2i64 * (s.len() as i64)) as usize));
    let mut prev: i64 = 0i64;
    let mut many: bool = false;
    for (i, c) in s.char_indices() {
        let i = i as i64;
        if ((out.len() as i64) > 1099511627760i64) {
            return out;
        }
        if pruv_m_f_1_3_cjk((c as i64)) {
            if (prev == 0i64) {
                out.push_str(" ");
            } else {
                out.push(unsafe { ::std::char::from_u32_unchecked((prev) as u32) });
                out.push(c);
                out.push_str(" ");
                many = true;
            }
            prev = (c as i64);
        } else {
            if ((prev != 0i64) && (!many)) {
                out.push(unsafe { ::std::char::from_u32_unchecked((prev) as u32) });
                out.push_str(" ");
            }
            prev = 0i64;
            many = false;
            out.push(c);
        }
    }
    if (((prev != 0i64) && (!many)) && ((out.len() as i64) < 1099511627770i64)) {
        out.push(unsafe { ::std::char::from_u32_unchecked((prev) as u32) });
        out.push_str(" ");
    }
    return out;
}

#[allow(unused_mut, unused_variables, unused_parens, non_snake_case, non_camel_case_types, dead_code, unreachable_code, unreachable_patterns, unconditional_panic, arithmetic_overflow, unused_assignments, unused_comparisons)]
#[inline]
pub fn archive(s: &str) -> ::std::string::String {
    let pruv_big_0 = (s.len() as u64) > (1u64 << 40);
    #[cold] #[inline(never)] fn pruv_len_slow(s: usize) -> ! { panic!("pruv: invalid representation: {} (str length)", s) }
    if pruv_big_0 { pruv_len_slow(s.len()) }
    archive__pruv_body(s)
}

}
#[allow(unused_imports)]
pub use self::pruv_impl::*;

#[cfg(not(panic = "unwind"))]
compile_error!("Pruv Node-API requires panic = 'unwind' for checked entry contracts");
#[allow(non_snake_case, non_camel_case_types, unused_imports)]
mod pruv_node {
    use napi_derive::napi;
    use napi::bindgen_prelude::{Buffer, Uint8Array};

    #[allow(dead_code)]
    fn integer(n: f64, lo: f64, hi: f64) -> napi::Result<f64> {
        // Both bounds are within JS's safe integers. An i64 round trip
        // rejects fractions and NaN without calling the Windows CRT trunc.
        if n < lo || n > hi || n as i64 as f64 != n {
            return Err(napi::Error::new(napi::Status::InvalidArg, "expected a safe integer in range"));
        }
        Ok(n)
    }

    fn checked<T>(call: impl FnOnce() -> T) -> napi::Result<T> {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(call)).map_err(|p| {
            let msg = p.downcast_ref::<String>().map(String::as_str)
                .or_else(|| p.downcast_ref::<&str>().copied()).unwrap_or("Pruv entry failed");
            let status = if msg.starts_with("pruv: requires") || msg.starts_with("pruv: invalid representation") {
                napi::Status::InvalidArg
            } else {
                napi::Status::GenericFailure
            };
            napi::Error::new(status, msg.to_owned())
        })
    }
    #[napi(js_name = "buildBytes")]
    pub fn export_build_bytes(a0: Vec<String>) -> napi::Result<Buffer> {
        let answer = checked(|| super::pruv_impl::build_bytes(&a0))?;
        Ok(Buffer::from(answer))
    }
    #[napi(js_name = "archive")]
    pub fn export_archive(a0: String) -> napi::Result<String> {
        let answer = checked(|| super::pruv_impl::archive(&a0))?;
        Ok(answer)
    }
}
