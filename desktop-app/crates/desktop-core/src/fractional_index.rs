//! Base-62 fractional indexing (`0-9A-Za-z`, `MID_CHAR = 'V'`) with 100% behavioral
//! parity against `web-canvas/src/shared/fractionalIndex.ts` and Android `FractionalIndex.kt`.
//!
//! Per ADR-003, local clients NEVER perform full-lecture rebalancing — full-lecture
//! sort-key rebalancing is strictly server-authoritative.

pub const FRACTIONAL_INDEX_ALPHABET: &str =
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
pub const FRACTIONAL_INDEX_MID_CHAR: char = 'V';
pub const FRACTIONAL_INDEX_SOFT_MAX_LENGTH: usize = 128;

const ALPHABET_BYTES: &[u8] = FRACTIONAL_INDEX_ALPHABET.as_bytes();
const BASE: usize = ALPHABET_BYTES.len();

#[inline]
fn char_index(byte: u8) -> Option<usize> {
    match byte {
        b'0'..=b'9' => Some((byte - b'0') as usize),
        b'A'..=b'Z' => Some((byte - b'A') as usize + 10),
        b'a'..=b'z' => Some((byte - b'a') as usize + 36),
        _ => None,
    }
}

#[inline]
fn index_char(idx: usize) -> char {
    ALPHABET_BYTES[idx] as char
}

/// Base-62 fractional index namespace matching Keyleaf Web & Android semantics.
pub struct FractionalIndex;

impl FractionalIndex {
    pub const ALPHABET: &'static str = FRACTIONAL_INDEX_ALPHABET;
    pub const MID_CHAR: char = FRACTIONAL_INDEX_MID_CHAR;
    pub const SOFT_MAX_KEY_LENGTH: usize = FRACTIONAL_INDEX_SOFT_MAX_LENGTH;

    /// Returns the canonical midpoint key (`"V"`) for the first block in an empty lecture.
    pub fn initial_key() -> String {
        Self::MID_CHAR.to_string()
    }

    /// Returns `true` iff `key` is non-empty, contains only base-62 ASCII characters,
    /// and does not end with `'0'`.
    pub fn is_valid_key(key: &str) -> bool {
        if key.is_empty() || key.ends_with('0') {
            return false;
        }
        key.bytes().all(|b| char_index(b).is_some())
    }

    /// Computes a base-62 key strictly ordered between `prev` and `next` using
    /// the default soft max length (`128`).
    pub fn key_between(prev: Option<&str>, next: Option<&str>) -> Option<String> {
        Self::key_between_with_max_length(prev, next, Self::SOFT_MAX_KEY_LENGTH)
    }

    /// Computes a base-62 key strictly ordered between `prev` and `next` bounded by
    /// `max_key_length`. Returns `None` if bounds are invalid or no key fits.
    pub fn key_between_with_max_length(
        prev: Option<&str>,
        next: Option<&str>,
        max_key_length: usize,
    ) -> Option<String> {
        if max_key_length == 0 {
            return None;
        }
        if let Some(l) = prev
            && !l.bytes().all(|b| char_index(b).is_some())
        {
            return None;
        }
        if let Some(r) = next
            && !r.bytes().all(|b| char_index(b).is_some())
        {
            return None;
        }

        match (prev, next) {
            (None, None) => Some(Self::initial_key()),
            (Some(l), Some(r)) if l >= r => None,
            (Some(l), None) => {
                if l.is_empty() {
                    return Some(Self::initial_key());
                }
                let last_byte = *l.as_bytes().last()?;
                let last_idx = char_index(last_byte)?;
                let mut candidate = String::with_capacity(l.len() + 1);
                if last_idx < BASE - 1 {
                    candidate.push_str(&l[..l.len() - 1]);
                    candidate.push(index_char(last_idx + 1));
                } else {
                    candidate.push_str(l);
                    candidate.push(Self::MID_CHAR);
                }
                (candidate.len() <= max_key_length).then_some(candidate)
            }
            (None, Some(r)) => {
                let r_bytes = r.as_bytes();
                for (i, &rb) in r_bytes.iter().enumerate().take(max_key_length) {
                    let r_idx = char_index(rb)?;
                    if r_idx > 1 {
                        let mut candidate = String::with_capacity(i + 1);
                        candidate.push_str(&r[..i]);
                        candidate.push(index_char(r_idx / 2));
                        return (candidate.len() <= max_key_length).then_some(candidate);
                    }
                    if r_idx == 1 {
                        let mut candidate = String::with_capacity(i + 2);
                        candidate.push_str(&r[..i]);
                        candidate.push('0');
                        candidate.push(Self::MID_CHAR);
                        return (candidate.len() <= max_key_length).then_some(candidate);
                    }
                }
                None
            }
            (Some(l), Some(r)) => {
                let l_bytes = l.as_bytes();
                let r_bytes = r.as_bytes();
                for (i, &rb) in r_bytes.iter().enumerate().take(max_key_length) {
                    let l_idx = if i < l_bytes.len() {
                        char_index(l_bytes[i])?
                    } else {
                        0
                    };
                    let r_idx = char_index(rb)?;
                    if l_idx == r_idx {
                        continue;
                    }
                    if r_idx - l_idx > 1 {
                        let mid = (l_idx + r_idx) / 2;
                        let mut candidate = String::with_capacity(i + 1);
                        candidate.push_str(&r[..i]);
                        candidate.push(index_char(mid));
                        return (candidate.len() <= max_key_length).then_some(candidate);
                    }
                    let mut prefix = String::with_capacity(i + 1);
                    prefix.push_str(&r[..i]);
                    prefix.push(index_char(l_idx));
                    let remaining_budget = max_key_length.saturating_sub(prefix.len());
                    let suffix = if i + 1 < l.len() {
                        Self::key_between_with_max_length(
                            Some(&l[i + 1..]),
                            None,
                            remaining_budget,
                        )?
                    } else {
                        if remaining_budget == 0 {
                            return None;
                        }
                        Self::MID_CHAR.to_string()
                    };
                    let candidate = format!("{prefix}{suffix}");
                    return (candidate.len() <= max_key_length).then_some(candidate);
                }
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initial_key_and_validation_match_web_and_android() {
        assert_eq!(FractionalIndex::initial_key(), "V");
        assert_eq!(
            FractionalIndex::key_between(None, None).as_deref(),
            Some("V")
        );
        assert!(FractionalIndex::is_valid_key("V"));
        assert!(FractionalIndex::is_valid_key("0V"));
        assert!(FractionalIndex::is_valid_key("zV"));
        assert!(!FractionalIndex::is_valid_key(""));
        assert!(!FractionalIndex::is_valid_key("0"));
        assert!(!FractionalIndex::is_valid_key("A0"));
        assert!(!FractionalIndex::is_valid_key("A-B"));
        assert!(!FractionalIndex::is_valid_key("đ"));
    }

    #[test]
    fn exact_parity_vectors_with_web_fractional_index() {
        assert_eq!(
            FractionalIndex::key_between(Some("V"), None).as_deref(),
            Some("W")
        );
        assert_eq!(
            FractionalIndex::key_between(Some("z"), None).as_deref(),
            Some("zV")
        );
        assert_eq!(
            FractionalIndex::key_between(Some(""), None).as_deref(),
            Some("V")
        );
        assert_eq!(
            FractionalIndex::key_between(None, Some("V")).as_deref(),
            Some("F")
        );
        assert_eq!(
            FractionalIndex::key_between(None, Some("1")).as_deref(),
            Some("0V")
        );
        assert_eq!(
            FractionalIndex::key_between(None, Some("01")).as_deref(),
            Some("00V")
        );
        assert_eq!(
            FractionalIndex::key_between(Some("A"), Some("B")).as_deref(),
            Some("AV")
        );
        assert_eq!(
            FractionalIndex::key_between(Some("AV"), Some("B")).as_deref(),
            Some("AW")
        );
        assert_eq!(
            FractionalIndex::key_between(Some("Az"), Some("B")).as_deref(),
            Some("AzV")
        );
        assert_eq!(
            FractionalIndex::key_between(Some("A"), Some("C")).as_deref(),
            Some("B")
        );
        assert_eq!(
            FractionalIndex::key_between(Some("A"), Some("A0V")).as_deref(),
            Some("A0F")
        );
    }

    #[test]
    fn rejects_invalid_ordering_characters_and_length_overflow() {
        assert_eq!(FractionalIndex::key_between(Some("V"), Some("V")), None);
        assert_eq!(FractionalIndex::key_between(Some("W"), Some("V")), None);
        assert_eq!(FractionalIndex::key_between(Some("V!"), None), None);
        assert_eq!(FractionalIndex::key_between(None, Some("V!")), None);
        assert_eq!(FractionalIndex::key_between(None, Some("0")), None);
        assert_eq!(
            FractionalIndex::key_between_with_max_length(None, None, 0),
            None
        );
        assert_eq!(
            FractionalIndex::key_between_with_max_length(Some("z"), None, 1),
            None
        );
    }

    #[test]
    fn repeated_append_prepend_and_midpoint_insertions_preserve_strict_order() {
        let mut keys = vec![FractionalIndex::initial_key()];
        for _ in 0..80 {
            let next = FractionalIndex::key_between(keys.last().map(String::as_str), None)
                .expect("append key");
            assert!(FractionalIndex::is_valid_key(&next));
            assert!(keys.last().unwrap() < &next);
            keys.push(next);
        }

        let mut head = FractionalIndex::initial_key();
        for _ in 0..25 {
            let prev = FractionalIndex::key_between(None, Some(&head)).expect("prepend key");
            assert!(FractionalIndex::is_valid_key(&prev));
            assert!(prev < head);
            head = prev;
        }

        let mut left = "A".to_string();
        let right = "B".to_string();
        for _ in 0..40 {
            let mid =
                FractionalIndex::key_between(Some(&left), Some(&right)).expect("midpoint key");
            assert!(FractionalIndex::is_valid_key(&mid));
            assert!(left < mid && mid < right);
            left = mid;
        }
    }
}
