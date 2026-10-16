#![no_main]

use libfuzzer_sys::fuzz_target;
use penguin_lib::broker::batch_frame::parse_batch;

fuzz_target!(|data: &[u8]| {
    let (count_bytes, frame) = data.split_at(data.len().min(4));
    let mut count = [0_u8; 4];
    count[..count_bytes.len()].copy_from_slice(count_bytes);
    let _ = parse_batch(frame, u32::from_le_bytes(count));
});
