//! The built-in Lark app (企鹅APP) credentials, sealed into the source by
//! `scripts/lark-embed-app.mjs` (see `embedded.rs`). Decrypted only inside
//! [`with_app`], into buffers wiped on return. Not exposed to any Tauri command or MCP tool.

use std::fmt;

use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use zeroize::Zeroizing;

#[rustfmt::skip]
mod embedded;

/// Must match `AAD` in `scripts/lark-embed-app.mjs`.
const AAD: &[u8] = b"penguin-lark-app-v1";

/// The built-in app could not be opened (tampered or malformed embedded data).
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Unavailable;

impl fmt::Debug for Unavailable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LarkAppUnavailable")
    }
}

impl fmt::Display for Unavailable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the built-in Lark app is unavailable")
    }
}

impl std::error::Error for Unavailable {}

/// Decrypted `appId '\n' appSecret`; wiped on drop, never printed.
struct Opened {
    buf: Zeroizing<Vec<u8>>,
    len: usize,
}

impl fmt::Debug for Opened {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Opened(<redacted>)")
    }
}

impl Opened {
    fn parts(&self) -> Result<(&str, &str), Unavailable> {
        let text = std::str::from_utf8(&self.buf[..self.len]).map_err(|_| Unavailable)?;
        let (id, secret) = text.split_once('\n').ok_or(Unavailable)?;
        if !id.starts_with("cli_") || secret.is_empty() {
            return Err(Unavailable);
        }
        Ok((id, secret))
    }
}

fn open(ciphertext: &[u8], nonce: [u8; 12], parts: &[[u8; 32]; 3]) -> Result<Opened, Unavailable> {
    let mut key = Zeroizing::new([0u8; 32]);
    for (i, byte) in key.iter_mut().enumerate() {
        *byte = parts[0][i] ^ parts[1][i] ^ parts[2][i];
    }
    // shortcut: ring keeps its own AES key schedule and does not wipe it on drop; fine for an extractable app secret.
    let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key[..]).map_err(|_| Unavailable)?);
    let mut buf = Zeroizing::new(ciphertext.to_vec());
    let len = key
        .open_in_place(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(AAD),
            &mut buf,
        )
        .map_err(|_| Unavailable)?
        .len();
    Ok(Opened { buf, len })
}

/// Runs `f` with the app id and secret; both are wiped as soon as `f` returns.
/// Fails closed if the embedded data does not decrypt to a valid app.
pub(crate) fn with_app<R>(f: impl FnOnce(&str, &str) -> R) -> Result<R, Unavailable> {
    let opened = open(&embedded::CIPHERTEXT, embedded::NONCE, &embedded::KEY_PARTS)?;
    let (id, secret) = opened.parts()?;
    Ok(f(id, secret))
}

/// Whether this build carries a working built-in Lark app.
pub(crate) fn configured() -> bool {
    with_app(|_, _| ()).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn embedded_open() -> Result<Opened, Unavailable> {
        open(&embedded::CIPHERTEXT, embedded::NONCE, &embedded::KEY_PARTS)
    }

    #[test]
    fn the_embedded_app_decrypts_to_a_valid_shape() {
        assert!(configured());
        let (id_ok, secret_ok) = with_app(|id, secret| {
            (
                id.len() > 4
                    && id.len() <= 68
                    && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
                (16..=128).contains(&secret.len())
                    && secret.bytes().all(|b| b.is_ascii_alphanumeric()),
            )
        })
        .expect("embedded app opens");
        assert!(id_ok, "app id has the wrong shape");
        assert!(secret_ok, "app secret has the wrong shape");
    }

    #[test]
    fn debug_and_display_never_reveal_the_secret() {
        let opened = embedded_open().expect("embedded app opens");
        let (id, secret) = opened.parts().expect("valid parts");
        let shown = [
            format!("{opened:?}"),
            format!("{:?} {}", Unavailable, Unavailable),
            format!("{:?}", with_app(|_, _| ())),
        ]
        .join(" ");
        assert!(
            !shown.contains(secret),
            "a Debug/Display output contains the secret"
        );
        assert!(
            !shown.contains(id),
            "a Debug/Display output contains the app id"
        );
    }

    #[test]
    fn tampered_data_fails_closed() {
        let mut ciphertext = embedded::CIPHERTEXT;
        ciphertext[0] ^= 1;
        assert!(open(&ciphertext, embedded::NONCE, &embedded::KEY_PARTS).is_err());

        let mut tag = embedded::CIPHERTEXT;
        let last = tag.len() - 1;
        tag[last] ^= 1;
        assert!(open(&tag, embedded::NONCE, &embedded::KEY_PARTS).is_err());

        let mut nonce = embedded::NONCE;
        nonce[0] ^= 1;
        assert!(open(&embedded::CIPHERTEXT, nonce, &embedded::KEY_PARTS).is_err());

        let mut parts = embedded::KEY_PARTS;
        parts[2][0] ^= 1;
        assert!(open(&embedded::CIPHERTEXT, embedded::NONCE, &parts).is_err());
    }

    #[test]
    fn the_generated_file_holds_no_plain_credentials() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/src/lark_app/embedded.rs");
        let file = std::fs::read_to_string(path).expect("embedded.rs is readable");
        let opened = embedded_open().expect("embedded app opens");
        let (id, secret) = opened.parts().expect("valid parts");
        // The generator writes bytes as `0x..` lists; a plain value written that way must not appear either.
        let as_bytes = |s: &str| s.bytes().map(|b| format!("0x{b:02x}")).collect::<Vec<_>>();
        let compact = file.replace([' ', '\n'], "");
        for (name, value) in [("app id", id), ("app secret", secret)] {
            assert!(
                !file.contains(value),
                "embedded.rs contains the plain {name}"
            );
            let hex = as_bytes(value).join(",");
            assert!(
                !compact.contains(&hex),
                "embedded.rs contains the {name} as plain bytes"
            );
        }
    }
}
