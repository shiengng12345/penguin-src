//! Dependency-free validation for the shipped Pulsar producer input boundary.
//!
//! This module is shared by the normal binary adapter and the native fuzz
//! target. Keeping the allocation and metadata policy outside the SDK-heavy
//! producer module means fuzzing exercises the exact production validator,
//! not a copy or a test-only approximation.
//!
//! Any future Phase C Tauri send command must route through this validator and
//! add an IPC-layer bound before deserializing an untrusted multi-megabyte
//! payload. Calling the binary SDK directly from a command is not an allowed
//! alternate path.

use std::collections::HashSet;

pub const MAX_PRODUCE_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_PRODUCE_KEY_BYTES: usize = 64 * 1024;
pub const MAX_PRODUCE_PROPERTIES: usize = 256;
pub const MAX_PROPERTY_KEY_BYTES: usize = 256;
pub const MAX_PROPERTY_VALUE_BYTES: usize = 16 * 1024;
pub const MAX_PROPERTIES_BYTES: usize = 1024 * 1024;
pub const MAX_TOPIC_BYTES: usize = 1024;

/// A character no text field may hold: a control character (U+0085 among them) or a line or paragraph separator.
pub fn is_forbidden_text_control(character: char) -> bool {
    character.is_control() || matches!(character, '\u{2028}' | '\u{2029}')
}

fn contains_forbidden_text_control(value: &str) -> bool {
    value.chars().any(is_forbidden_text_control)
}

fn is_valid_topic_shape(topic: &str) -> bool {
    let Some((domain, rest)) = topic.split_once("://") else {
        return false;
    };
    if !matches!(domain, "persistent" | "non-persistent") || rest.contains(['?', '#', '\\']) {
        return false;
    }

    let segments: Vec<&str> = rest.split('/').collect();
    segments.len() == 3
        && segments.iter().all(|segment| {
            !segment.is_empty()
                && *segment != "."
                && *segment != ".."
                && !contains_forbidden_text_control(segment)
        })
}

/// Validates caller-controlled material before a Producer is opened.
///
/// The error text is static because the caller's topic, property names and
/// values must never be copied into an operator-facing error by this boundary.
pub fn validate_message_input(
    topic: &str,
    payload: &[u8],
    props: &[(String, String)],
    key: Option<&[u8]>,
) -> Result<(), &'static str> {
    if topic.is_empty()
        || topic.len() > MAX_TOPIC_BYTES
        || contains_forbidden_text_control(topic)
        || !is_valid_topic_shape(topic)
    {
        return Err("producer topic is invalid or contains control characters");
    }
    if payload.len() > MAX_PRODUCE_PAYLOAD_BYTES {
        return Err("producer payload exceeds the 16 MiB safety limit");
    }
    if key.is_some_and(|value| value.len() > MAX_PRODUCE_KEY_BYTES) {
        return Err("producer message key exceeds the 64 KiB safety limit");
    }
    if props.len() > MAX_PRODUCE_PROPERTIES {
        return Err("producer properties exceed the 256-entry safety limit");
    }

    let mut seen = HashSet::with_capacity(props.len());
    let mut total_bytes = 0usize;
    for (property_key, property_value) in props {
        if property_key.is_empty()
            || property_key.len() > MAX_PROPERTY_KEY_BYTES
            || contains_forbidden_text_control(property_key)
        {
            return Err("producer property key is invalid or contains control characters");
        }
        if property_value.len() > MAX_PROPERTY_VALUE_BYTES
            || contains_forbidden_text_control(property_value)
        {
            return Err("producer property value is too long or contains control characters");
        }
        if !seen.insert(property_key) {
            return Err("producer properties contain a duplicate key");
        }
        total_bytes = total_bytes
            .checked_add(property_key.len())
            .and_then(|bytes| bytes.checked_add(property_value.len()))
            .ok_or("producer property metadata size overflowed")?;
        if total_bytes > MAX_PROPERTIES_BYTES {
            return Err("producer properties exceed the 1 MiB safety limit");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_topic_shapes_are_accepted_and_ambiguous_shapes_are_rejected() {
        assert!(is_valid_topic_shape("persistent://public/default/orders"));
        assert!(is_valid_topic_shape("non-persistent://tenant/ns/orders.v1"));
        assert!(is_valid_topic_shape(
            "persistent://public/default/orders%20a:b@c"
        ));
        for topic in [
            "orders",
            "persistent://public/default",
            "persistent://public/default/orders/extra",
            "persistent://public//orders",
            "persistent://public/default/..",
            "persistent://public/default/orders?redirect=1",
        ] {
            assert!(
                !is_valid_topic_shape(topic),
                "accepted malformed topic {topic}"
            );
        }
    }

    #[test]
    fn all_control_and_line_separator_characters_are_rejected_in_text_fields() {
        for value in [
            "key\tname",
            "key\u{0001}name",
            "key\u{007f}name",
            "key\u{2028}name",
        ] {
            assert!(contains_forbidden_text_control(value));
        }
        assert!(!contains_forbidden_text_control("orders.v1"));
    }
}
