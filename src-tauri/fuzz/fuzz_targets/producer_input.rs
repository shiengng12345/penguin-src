#![no_main]

use libfuzzer_sys::fuzz_target;
use penguin_lib::broker::producer_input::validate_message_input;

fuzz_target!(|data: &[u8]| {
    let property_value = String::from_utf8_lossy(data).into_owned();
    let properties = if data.first().is_some_and(|byte| byte % 2 == 0) {
        vec![("fuzz-key".to_string(), property_value)]
    } else {
        vec![
            ("fuzz-key".to_string(), property_value.clone()),
            ("fuzz-key".to_string(), property_value),
        ]
    };
    let _ = validate_message_input(
        "persistent://public/default/fuzz-topic",
        data,
        &properties,
        Some(data),
    );
});
