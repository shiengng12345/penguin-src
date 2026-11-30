//! Decompressing one entry a Reader receives, never past a cap: the decoder the vendored
//! client's Readers are given (`pulsar::consumer::PayloadDecoder`). The client's own codecs
//! are behind features this build leaves off, and they read without a limit, so a broker
//! could hand over a small zlib or zstd entry that expands without bound.
//!
//! All four Pulsar codecs, including the two forms each of Snappy and zlib that real
//! producers write: Pulsar's Java client writes a raw Snappy block and a zlib stream that is
//! sync-flushed but never finished; the vendored producer writes framed Snappy.

use pulsar::consumer::{EntryRefusal, PayloadDecoder};
use pulsar::proto::CompressionType;
use std::io::Read;

/// What an entry decompressed to.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Decoded {
    Bytes(Vec<u8>),
    /// It would be larger than the cap; nothing past the cap was produced.
    Capped {
        limit: u64,
        declared: Option<u64>,
    },
    UnknownCodec,
}

/// The entry is not what its codec says it is.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Undecodable;

/// The stream identifier that opens the framed Snappy layout, which the vendored producer
/// writes; Pulsar's Java client writes a raw block.
const SNAPPY_STREAM_IDENTIFIER: &[u8] = b"\xff\x06\x00\x00sNaPpY";

/// Bounded even when the declared size lies: output stops at the cap.
fn read_capped(
    reader: impl Read,
    cap: usize,
    declared: Option<u64>,
) -> Result<Decoded, Undecodable> {
    let mut out = Vec::new();
    reader
        .take(cap as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|_| Undecodable)?;
    if out.len() > cap {
        return Ok(Decoded::Capped {
            limit: cap as u64,
            declared,
        });
    }
    Ok(Decoded::Bytes(out))
}

/// What `Deflater.SYNC_FLUSH` ends with: an empty stored block's length and its complement.
/// The block's three header bits share a byte with whatever came before them, so that byte is
/// not always zero (`zlib-sync-flush-mid-byte.bin` ends `17 00 00 ff ff`).
const SYNC_FLUSH_END: [u8; 4] = [0x00, 0x00, 0xff, 0xff];

/// How a zlib stream ended, and what proved its output whole.
#[derive(Debug)]
enum ZlibEnd {
    /// A final block and a checksum the decoder verified.
    Finished,
    /// No final block and no checksum: proved by completing the stream ourselves.
    SyncFlushed,
    Capped,
}

fn adler32(data: &[u8]) -> u32 {
    let (mut a, mut b) = (1u32, 0u32);
    for chunk in data.chunks(5552) {
        for &byte in chunk {
            a += u32::from(byte);
            b += a;
        }
        a %= 65521;
        b %= 65521;
    }
    (b << 16) | a
}

/// A stream that reaches its end has its Adler-32 verified by the decoder. Pulsar's Java
/// client never ends one (`java-zlib-sync-flush.bin`: a sync flush, no final block, no
/// checksum), so that form is accepted only when the input ends exactly after
/// `SYNC_FLUSH_END` at a block boundary. That is proved by handing the decoder a final empty
/// block and a checksum of our own output and requiring it to end the stream on them; its
/// content then rests on the declared size alone. Bytes after a finished stream are ignored:
/// a producer writes none, and they decode to nothing.
///
/// Never more than `cap + 1` bytes are produced.
fn zlib_inflate(body: &[u8], cap: usize) -> Result<(Vec<u8>, ZlibEnd), Undecodable> {
    use flate2::{Decompress, FlushDecompress, Status};
    const STEP: usize = 64 * 1024;
    let mut decoder = Decompress::new(true);
    let mut out = Vec::new();
    let mut scratch = vec![0u8; STEP];
    loop {
        let consumed = decoder.total_in() as usize;
        let room = (cap + 1 - out.len()).min(STEP);
        let produced_before = decoder.total_out();
        let status = decoder
            .decompress(
                &body[consumed..],
                &mut scratch[..room],
                FlushDecompress::Sync,
            )
            .map_err(|_| Undecodable)?;
        let produced = (decoder.total_out() - produced_before) as usize;
        out.extend_from_slice(&scratch[..produced]);
        if out.len() > cap {
            return Ok((out, ZlibEnd::Capped));
        }
        let progressed = produced > 0 || decoder.total_in() as usize > consumed;
        match status {
            Status::StreamEnd => return Ok((out, ZlibEnd::Finished)),
            _ if progressed => continue,
            _ => break,
        }
    }
    // The decoder wants more input and there is none.
    let all_consumed = decoder.total_in() as usize == body.len();
    if !all_consumed || !body.ends_with(&SYNC_FLUSH_END) {
        return Err(Undecodable);
    }
    let mut tail = vec![0x01, 0x00, 0x00, 0xff, 0xff];
    tail.extend_from_slice(&adler32(&out).to_be_bytes());
    let before = decoder.total_out();
    let status = decoder
        .decompress(&tail, &mut scratch[..1], FlushDecompress::Finish)
        .map_err(|_| Undecodable)?;
    let ended_on_the_tail = status == Status::StreamEnd && decoder.total_out() == before;
    if !ended_on_the_tail {
        return Err(Undecodable);
    }
    Ok((out, ZlibEnd::SyncFlushed))
}

fn zlib_capped(body: &[u8], cap: usize, declared: Option<u64>) -> Result<Decoded, Undecodable> {
    let (out, end) = zlib_inflate(body, cap)?;
    match end {
        ZlibEnd::Capped => Ok(Decoded::Capped {
            limit: cap as u64,
            declared,
        }),
        ZlibEnd::SyncFlushed if declared.is_some_and(|size| size != out.len() as u64) => {
            Err(Undecodable)
        }
        ZlibEnd::Finished | ZlibEnd::SyncFlushed => Ok(Decoded::Bytes(out)),
    }
}

/// `codec` as Pulsar names it (`ZLIB`, `ZSTD`, `SNAPPY`, `LZ4`, any case).
pub(crate) fn decompress(
    codec: &str,
    declared: Option<u64>,
    body: &[u8],
    cap: usize,
) -> Result<Decoded, Undecodable> {
    let capped = Decoded::Capped {
        limit: cap as u64,
        declared,
    };
    if declared.is_some_and(|size| size > cap as u64) {
        return Ok(capped);
    }
    match codec.to_ascii_uppercase().as_str() {
        "NONE" => Ok(Decoded::Bytes(body.to_vec())),
        "ZLIB" => zlib_capped(body, cap, declared),
        "ZSTD" => {
            let decoder = ruzstd::decoding::StreamingDecoder::new(body).map_err(|_| Undecodable)?;
            read_capped(decoder, cap, declared)
        }
        "SNAPPY" if body.starts_with(SNAPPY_STREAM_IDENTIFIER) => {
            read_capped(snap::read::FrameDecoder::new(body), cap, declared)
        }
        "SNAPPY" => {
            if snap::raw::decompress_len(body).map_err(|_| Undecodable)? > cap {
                return Ok(capped);
            }
            snap::raw::Decoder::new()
                .decompress_vec(body)
                .map(Decoded::Bytes)
                .map_err(|_| Undecodable)
        }
        "LZ4" => {
            // A raw LZ4 block does not record its size, so it must be declared; the output
            // buffer is exactly the checked size.
            let size = declared.ok_or(Undecodable)?;
            lz4_flex::block::decompress(body, size as usize)
                .map(Decoded::Bytes)
                .map_err(|_| Undecodable)
        }
        _ => Ok(Decoded::UnknownCodec),
    }
}

/// The decoder a Reader is given, so every Reader has one set of caps and one Snappy rule.
#[derive(Debug)]
pub struct CappedDecoder;

impl PayloadDecoder for CappedDecoder {
    fn decode(
        &self,
        codec: CompressionType,
        declared_size: Option<u32>,
        body: &[u8],
        limit: usize,
    ) -> Result<Vec<u8>, EntryRefusal> {
        match decompress(
            codec.as_str_name(),
            declared_size.map(u64::from),
            body,
            limit,
        ) {
            Ok(Decoded::Bytes(bytes)) => Ok(bytes),
            Ok(Decoded::Capped { limit, .. }) => Err(EntryRefusal::DecompressedTooLarge { limit }),
            Ok(Decoded::UnknownCodec) => Err(EntryRefusal::UnknownCodec),
            Err(Undecodable) => Err(EntryRefusal::Corrupt),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const JAVA_ZLIB: &[u8] =
        include_bytes!("../../../../tests/fixtures/broker/java-zlib-sync-flush.bin");
    const ZLIB_MID_BYTE: &[u8] =
        include_bytes!("../../../../tests/fixtures/broker/zlib-sync-flush-mid-byte.bin");

    fn zlib(data: &[u8]) -> Vec<u8> {
        let mut e = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        e.write_all(data).unwrap();
        e.finish().unwrap()
    }

    fn zstd(data: &[u8]) -> Vec<u8> {
        ruzstd::encoding::compress_to_vec(data, ruzstd::encoding::CompressionLevel::Fastest)
    }

    fn snappy(data: &[u8]) -> Vec<u8> {
        snap::raw::Encoder::new().compress_vec(data).unwrap()
    }

    fn bytes(decoded: Result<Decoded, Undecodable>) -> Vec<u8> {
        match decoded {
            Ok(Decoded::Bytes(bytes)) => bytes,
            other => panic!("expected bytes, got {other:?}"),
        }
    }

    /// Pulsar's Java client writes a raw block and the vendored producer a framed stream,
    /// and a framed bomb has no length up front to refuse it by.
    #[test]
    fn snappy_reads_a_raw_block_and_a_framed_stream_under_the_cap() {
        let data = vec![7u8; 8192];
        let mut framed = snap::write::FrameEncoder::new(Vec::new());
        framed.write_all(&data).unwrap();
        let framed = framed.into_inner().unwrap();
        for body in [snappy(&data), framed] {
            assert_eq!(bytes(decompress("SNAPPY", None, &body, 8192)), data);
            let capped = decompress("SNAPPY", None, &body, 8191).unwrap();
            assert!(matches!(capped, Decoded::Capped { limit: 8191, .. }));
        }
    }

    /// The bytes a Pulsar 4.2.4 Java producer stored for `{"note": "the same words again "
    /// x 4000}` as ZLIB: no final block, no checksum, so nothing but the declared size
    /// vouches for them. (Whether a plain stream reader refuses them depends on the flate2
    /// version: the one this app locks reads them to the end without a word.)
    #[test]
    fn a_java_producers_zlib_entry_is_a_sync_flushed_stream_and_decodes() {
        let expected = format!(r#"{{"note":"{}"}}"#, "the same words again ".repeat(4000));
        let (_, end) = zlib_inflate(JAVA_ZLIB, 4 * 1024 * 1024).unwrap();
        assert!(
            matches!(end, ZlibEnd::SyncFlushed),
            "no final block and no checksum"
        );

        let declared = Some(expected.len() as u64);
        assert_eq!(
            bytes(decompress("ZLIB", declared, JAVA_ZLIB, 4 * 1024 * 1024)),
            expected.as_bytes()
        );
        assert!(matches!(
            decompress("ZLIB", None, JAVA_ZLIB, 4 * 1024 * 1024).unwrap(),
            Decoded::Bytes(_)
        ));
        // Cut short, it is not the entry, whatever the declared size says.
        assert!(decompress("ZLIB", declared, &JAVA_ZLIB[..200], 4 * 1024 * 1024).is_err());
        assert!(decompress("ZLIB", Some(10), JAVA_ZLIB, 4 * 1024 * 1024).is_err());
        assert!(matches!(
            decompress("ZLIB", declared, JAVA_ZLIB, 1000).unwrap(),
            Decoded::Capped { limit: 1000, .. }
        ));
    }

    const ZLIB_CAP: usize = 4 * 1024 * 1024;

    fn zlib_bytes(body: &[u8], declared: Option<u64>) -> Result<Vec<u8>, Undecodable> {
        match decompress("ZLIB", declared, body, ZLIB_CAP)? {
            Decoded::Bytes(bytes) => Ok(bytes),
            other => panic!("expected bytes, got {other:?}"),
        }
    }

    /// "Input ran out" and "the length matches" are not completeness: a non-final stored
    /// block short of its length, with and without a declared size that happens to equal
    /// what came out; a finished stream whose checksum was cut off, declared size matching.
    #[test]
    fn a_cut_short_zlib_stream_is_refused_whatever_the_declared_size_says() {
        let short_block = [0x78, 0x01, 0x00, 0x03, 0x00, 0xfc, 0xff, b'a', b'b'];
        assert!(zlib_bytes(&short_block, None).is_err());
        assert!(zlib_bytes(&short_block, Some(2)).is_err());
        assert!(zlib_bytes(&short_block, Some(3)).is_err());

        let whole = zlib(b"hunter2 and then some");
        let without_checksum = &whole[..whole.len() - 4];
        assert!(zlib_bytes(without_checksum, None).is_err());
        assert!(zlib_bytes(without_checksum, Some(21)).is_err());
        assert_eq!(
            zlib_bytes(&whole, Some(21)).unwrap(),
            b"hunter2 and then some"
        );
    }

    #[test]
    fn a_finished_zlib_stream_with_a_flipped_byte_is_refused() {
        let mut flipped = zlib(&b"the same words again ".repeat(100));
        let middle = flipped.len() / 2;
        flipped[middle] ^= 0x10;
        assert!(zlib_bytes(&flipped, None).is_err());
    }

    /// The flush block's header bits share a byte with the data before it, so the stream's last
    /// five bytes are not a fixed pattern. The fixture is zlib's own output and ends
    /// `17 00 00 ff ff`.
    #[test]
    fn a_sync_flushed_stream_ending_mid_byte_still_decodes() {
        let mut text = "{\"note\":\"".to_owned();
        text.push_str(&"the same words again ".repeat(4000));
        text.push_str("\",\"password\":\"canary-body-QQ73\"}");
        assert_ne!(
            ZLIB_MID_BYTE[ZLIB_MID_BYTE.len() - 5],
            0,
            "the case this test is for"
        );
        let (out, end) = zlib_inflate(ZLIB_MID_BYTE, 1024 * 1024).unwrap();
        assert!(matches!(end, ZlibEnd::SyncFlushed));
        assert_eq!(out, text.as_bytes());
        // Cut anywhere else, it is not a stream that ended.
        assert!(zlib_inflate(&ZLIB_MID_BYTE[..ZLIB_MID_BYTE.len() - 1], 1024 * 1024).is_err());
    }

    /// The sync-flush form is accepted only as a whole: ending in the marker is not enough
    /// if the marker is not at a block boundary.
    #[test]
    fn a_sync_flushed_zlib_stream_is_accepted_only_at_a_block_boundary() {
        let mut mid_block_then_marker = JAVA_ZLIB[..200].to_vec();
        mid_block_then_marker.extend_from_slice(&[0x00, 0x00, 0x00, 0xff, 0xff]);
        assert!(zlib_bytes(&mid_block_then_marker, None).is_err());
        let mut two_markers = JAVA_ZLIB.to_vec();
        two_markers.extend_from_slice(&[0x00, 0x00, 0x00, 0xff, 0xff]);
        assert!(
            zlib_bytes(&two_markers, None).is_ok(),
            "a second sync flush is still a boundary"
        );
    }

    /// The step is 64 KiB; a cap that is not a multiple of it must still never let more
    /// than `cap + 1` bytes out, whatever the real size.
    #[test]
    fn zlib_output_never_exceeds_the_cap_by_more_than_one_byte() {
        let real = vec![7u8; 131_072];
        for cap in [100_000, 65_535, 65_537, 1, 0] {
            let (out, end) = zlib_inflate(&zlib(&real), cap).unwrap();
            assert!(matches!(end, ZlibEnd::Capped), "{cap}");
            assert_eq!(out.len(), cap + 1, "{cap}");
        }
        let (out, end) = zlib_inflate(&zlib(&real), 131_072).unwrap();
        assert!(matches!(end, ZlibEnd::Finished));
        assert_eq!(out, real);
    }

    #[test]
    fn all_four_codecs_decompress_and_the_codec_name_is_any_case() {
        let body = br#"{"password":"hunter2"}"#.repeat(20);
        let size = Some(body.len() as u64);
        for (codec, compressed) in [
            ("ZLIB", zlib(&body)),
            ("ZSTD", zstd(&body)),
            ("SNAPPY", snappy(&body)),
            ("LZ4", lz4_flex::block::compress(&body)),
            ("lz4", lz4_flex::block::compress(&body)),
        ] {
            assert_eq!(
                bytes(decompress(codec, size, &compressed, 4096)),
                body,
                "{codec}"
            );
        }
        assert_eq!(bytes(decompress("NONE", None, b"plain", 4096)), b"plain");
        assert_eq!(
            decompress("BROTLI", None, b"x", 4096),
            Ok(Decoded::UnknownCodec)
        );
    }

    #[test]
    fn decompression_stops_at_the_cap_whatever_the_header_claims() {
        let bomb = vec![b'a'; 64 * 1024];
        for (codec, compressed) in [
            ("ZLIB", zlib(&bomb)),
            ("ZSTD", zstd(&bomb)),
            ("SNAPPY", snappy(&bomb)),
        ] {
            assert!(
                matches!(
                    decompress(codec, Some(10), &compressed, 4096),
                    Ok(Decoded::Capped { limit: 4096, .. })
                ),
                "{codec}"
            );
        }
        // LZ4's buffer is the declared size, so a lie is a failure, not growth.
        assert!(decompress("LZ4", Some(10), &lz4_flex::block::compress(&bomb), 4096).is_err());
        assert!(decompress("LZ4", None, &lz4_flex::block::compress(b"x"), 4096).is_err());
        // An honest large declaration is refused without decoding anything.
        assert_eq!(
            decompress("ZLIB", Some(9999), b"not even zlib", 4096),
            Ok(Decoded::Capped {
                limit: 4096,
                declared: Some(9999)
            })
        );
    }

    /// An endless stream: reading stops at the cap, it is not checked afterwards.
    #[test]
    fn decoding_stops_reading_at_the_cap() {
        struct Endless(u64);
        impl Read for Endless {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.0 += buf.len() as u64;
                assert!(self.0 < 1024 * 1024, "kept reading past the cap");
                buf.fill(b'a');
                Ok(buf.len())
            }
        }
        assert_eq!(
            read_capped(Endless(0), 4096, None),
            Ok(Decoded::Capped {
                limit: 4096,
                declared: None
            })
        );
    }

    #[test]
    fn the_readers_decoder_says_each_outcome_as_the_client_reads_it() {
        let body = b"the same words again ".repeat(100);
        let decoder = CappedDecoder;
        assert_eq!(
            decoder.decode(CompressionType::Zlib, None, &zlib(&body), 1 << 20),
            Ok(body.clone())
        );
        assert_eq!(
            decoder.decode(CompressionType::Zlib, None, &zlib(&body), 10),
            Err(EntryRefusal::DecompressedTooLarge { limit: 10 })
        );
        assert_eq!(
            decoder.decode(CompressionType::Zstd, None, b"not zstd", 1 << 20),
            Err(EntryRefusal::Corrupt)
        );
    }

    // Any broker can send any bytes: whatever they are, decoding never panics and never makes
    // more than the cap (zlib may finish one byte past it, as zlib_output_never_exceeds... says).
    mod fuzzed {
        use super::super::*;
        use proptest::prelude::*;

        proptest! {
            #![proptest_config(ProptestConfig::with_cases(512))]
            #[test]
            fn any_entry_decodes_within_the_cap_or_is_refused(
                codec in prop::sample::select(vec!["ZLIB", "ZSTD", "SNAPPY", "LZ4", "zlib", "BOGUS"]),
                declared in proptest::option::of(0u64..100_000),
                body in proptest::collection::vec(any::<u8>(), 0..2048),
                framed in any::<bool>(),
                cap in 1usize..65_536,
            ) {
                let body = if framed && codec == "SNAPPY" { [SNAPPY_STREAM_IDENTIFIER, &body].concat() } else { body };
                if let Ok(Decoded::Bytes(out)) = decompress(codec, declared, &body, cap) {
                    prop_assert!(out.len() <= cap + 1, "{codec}: {} bytes past a cap of {cap}", out.len());
                }
            }

            #[test]
            fn a_bomb_stops_at_the_cap(zeros in 1usize..400_000, cap in 1usize..4096) {
                use std::io::Write;
                let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
                z.write_all(&vec![0u8; zeros]).unwrap();
                let body = z.finish().unwrap();
                match decompress("ZLIB", None, &body, cap).unwrap() {
                    Decoded::Bytes(out) => prop_assert!(out.len() <= cap + 1 && zeros <= cap + 1),
                    Decoded::Capped { .. } => prop_assert!(zeros > cap),
                    Decoded::UnknownCodec => prop_assert!(false),
                }
            }
        }
    }
}
