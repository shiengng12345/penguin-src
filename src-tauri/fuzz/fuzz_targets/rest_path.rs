#![no_main]

use libfuzzer_sys::fuzz_target;
use penguin_lib::broker::ports::encode_rest_path_segment;

fuzz_target!(|data: &[u8]| {
    let value = String::from_utf8_lossy(data);
    let encoded = encode_rest_path_segment(&value);
    assert!(encoded
        .bytes()
        .all(|byte| { byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'~' | b'%') }));
    assert!(!encoded.contains('.'));
});
