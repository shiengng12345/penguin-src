//! A curl command read the way the REST page's cURL import reads it (src/lib/curl-parser.ts, kept
//! step for step, except that a JSON body is kept as typed), for the AI's `rest_import_curl`.

#[derive(Debug, Default, PartialEq)]
pub(crate) struct ParsedCurl {
    pub url: String,
    pub method: String,
    /// In order; a repeated name keeps its first place and its last value, as a JS object does.
    pub headers: Vec<(String, String)>,
    pub body: String,
    /// The body came from a `$'...'` payload that is not text: `body` is hex.
    pub hex: bool,
}

fn decode_ansi_c(raw: &[char]) -> Vec<u8> {
    let mut bytes = Vec::new();
    let push_char = |bytes: &mut Vec<u8>, c: char| bytes.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes());
    let hex_run = |from: usize, max: usize, radix: u32| -> String { raw[from.min(raw.len())..].iter().take(max).take_while(|c| c.is_digit(radix)).collect() };
    let mut i = 0;
    while i < raw.len() {
        let c = raw[i];
        if c != '\\' {
            push_char(&mut bytes, c);
            i += 1;
            continue;
        }
        let Some(&next) = raw.get(i + 1) else {
            bytes.push(0x5c);
            i += 1;
            continue;
        };
        match next {
            'x' => {
                let digits = hex_run(i + 2, 2, 16);
                if !digits.is_empty() {
                    bytes.push(u8::from_str_radix(&digits, 16).unwrap_or(0));
                    i += 2 + digits.len();
                    continue;
                }
            }
            'u' | 'U' => {
                let digits = hex_run(i + 2, if next == 'u' { 4 } else { 8 }, 16);
                if let Some(ch) = u32::from_str_radix(&digits, 16).ok().and_then(char::from_u32) {
                    push_char(&mut bytes, ch);
                    i += 2 + digits.len();
                    continue;
                }
            }
            '0'..='7' => {
                let digits = hex_run(i + 1, 3, 8);
                bytes.push((u32::from_str_radix(&digits, 8).unwrap_or(0) & 0xff) as u8);
                i += 1 + digits.len();
                continue;
            }
            _ => {}
        }
        let simple = match next {
            'n' => Some(0x0a),
            't' => Some(0x09),
            'r' => Some(0x0d),
            '\\' => Some(0x5c),
            '\'' => Some(0x27),
            '"' => Some(0x22),
            'a' => Some(0x07),
            'b' => Some(0x08),
            'f' => Some(0x0c),
            'v' => Some(0x0b),
            'e' => Some(0x1b),
            _ => None,
        };
        match simple {
            Some(byte) => bytes.push(byte),
            None => push_char(&mut bytes, next),
        }
        i += 2;
    }
    bytes
}

fn ansi_c_raw(src: &[char], quote: usize) -> (Vec<char>, usize) {
    let mut i = quote + 1;
    let mut out = Vec::new();
    while i < src.len() {
        if src[i] == '\\' {
            out.push('\\');
            if let Some(&c) = src.get(i + 1) {
                out.push(c);
            }
            i += 2;
            continue;
        }
        if src[i] == '\'' {
            return (out, i + 1);
        }
        out.push(src[i]);
        i += 1;
    }
    (out, i)
}

fn probably_text(bytes: &[u8]) -> bool {
    std::str::from_utf8(bytes).is_ok_and(|text| text.chars().all(|c| c >= ' ' || matches!(c, '\t' | '\n' | '\r')))
}

fn token(src: &[char], start: usize) -> (String, usize) {
    if let Some(&quote) = src.get(start).filter(|c| matches!(c, '\'' | '"')) {
        let mut i = start + 1;
        let mut out = String::new();
        while i < src.len() {
            if src[i] == '\\' {
                if let Some(&c) = src.get(i + 1) {
                    out.push(c);
                }
                i += 2;
            } else if src[i] == quote {
                return (out, i + 1);
            } else {
                out.push(src[i]);
                i += 1;
            }
        }
        return (out, i);
    }
    let mut i = start;
    while i < src.len() && src[i] != ' ' && src[i] != '\t' {
        i += 1;
    }
    (src[start.min(i)..i].iter().collect(), i)
}

fn skip_ws(src: &[char], mut i: usize) -> usize {
    while i < src.len() && matches!(src[i], ' ' | '\t') {
        i += 1;
    }
    i
}

fn starts(src: &[char], at: usize, word: &str) -> bool {
    word.chars().enumerate().all(|(k, c)| src.get(at + k) == Some(&c))
}

pub(crate) fn parse(input: &str) -> Option<ParsedCurl> {
    let normalized = input.trim().replace("\\\r\n", " ").replace("\\\n", " ").replace(['\r', '\n'], " ");
    if !normalized.to_lowercase().starts_with("curl") {
        return None;
    }
    let src: Vec<char> = normalized.chars().collect();
    let mut out = ParsedCurl::default();
    let mut i = 4;
    while i < src.len() {
        i = skip_ws(&src, i);
        if i >= src.len() {
            break;
        }
        if src[i] != '-' {
            let (value, end) = token(&src, i);
            i = end;
            if out.url.is_empty() && (value.starts_with("http://") || value.starts_with("https://")) {
                out.url = value;
            }
            continue;
        }
        if starts(&src, i, "-X") {
            let (value, end) = token(&src, skip_ws(&src, i + 2));
            out.method = value.to_uppercase();
            i = end;
        } else if starts(&src, i, "-H") || starts(&src, i, "--header") {
            let flag = if starts(&src, i, "--header") { 8 } else { 2 };
            let (value, end) = token(&src, skip_ws(&src, i + flag));
            i = end;
            if let Some(colon) = value.find(':').filter(|&at| at > 0) {
                let (name, rest) = (value[..colon].trim().to_owned(), value[colon + 1..].trim().to_owned());
                match out.headers.iter_mut().find(|(n, _)| *n == name) {
                    Some(slot) => slot.1 = rest,
                    None => out.headers.push((name, rest)),
                }
            }
        } else if starts(&src, i, "-d") || starts(&src, i, "--data") {
            let flag = if starts(&src, i, "--data-raw") {
                10
            } else if starts(&src, i, "--data-binary") {
                13
            } else if starts(&src, i, "--data") {
                6
            } else {
                2
            };
            i = skip_ws(&src, i + flag);
            if src.get(i) == Some(&'$') && src.get(i + 1) == Some(&'\'') {
                let (raw, end) = ansi_c_raw(&src, i + 1);
                let bytes = decode_ansi_c(&raw);
                i = end;
                if probably_text(&bytes) {
                    out.body = String::from_utf8(bytes).unwrap_or_default();
                    out.hex = false;
                } else {
                    out.body = bytes.iter().map(|b| format!("{b:02x}")).collect();
                    out.hex = true;
                }
            } else {
                if src.get(i) == Some(&'$') {
                    i += 1;
                }
                let (value, end) = token(&src, i);
                out.body = value;
                i = end;
            }
        } else {
            let (value, end) = token(&src, i);
            i = end;
            const NO_ARG: [&str; 9] = ["--compressed", "-k", "--insecure", "-s", "--silent", "-v", "--verbose", "-L", "--location"];
            if NO_ARG.contains(&value.as_str()) {
                continue;
            }
            // An unknown short flag takes the next token as its value.
            if value.starts_with('-') && !value.starts_with("--") && value.chars().count() == 2 {
                i = token(&src, skip_ws(&src, i)).1;
            }
        }
    }
    if out.url.is_empty() {
        return None;
    }
    if out.method.is_empty() {
        out.method = if out.body.is_empty() { "GET" } else { "POST" }.into();
    }
    // The page pretty-prints a JSON body here; serde_json would also sort its keys, so the body stays as typed.
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn reads_what_the_page_reads() {
        let parsed = parse("curl -X post 'https://api.example.invalid/v1/pay?x=1' \\\n  -H 'Content-Type: application/json' -H \"Authorization: Bearer abc.def\" --compressed -k --data-raw '{\"a\":1,\"b\":[true]}'").unwrap();
        assert_eq!(parsed.url, "https://api.example.invalid/v1/pay?x=1");
        assert_eq!(parsed.method, "POST");
        assert_eq!(parsed.headers, h(&[("Content-Type", "application/json"), ("Authorization", "Bearer abc.def")]));
        assert_eq!(parsed.body, "{\"a\":1,\"b\":[true]}");
        assert!(!parsed.hex);
    }

    #[test]
    fn method_defaults_and_unknown_flags() {
        assert_eq!(parse("curl https://a.invalid/x").unwrap().method, "GET");
        let p = parse("curl -o out.txt --header 'X-A: 1' -H 'X-A: 2' -d 'a=b' https://a.invalid/x").unwrap();
        assert_eq!((p.method.as_str(), p.body.as_str()), ("POST", "a=b"));
        assert_eq!(p.headers, h(&[("X-A", "2")]));
        assert_eq!(parse("wget https://a.invalid"), None);
        assert_eq!(parse("curl -H 'A: b'"), None, "no URL");
    }

    #[test]
    fn ansi_c_payloads() {
        let frame = parse(r"curl https://a.invalid/grpc --data-binary $'\x00\x00\x00\x00\x05hello'").unwrap();
        assert!(frame.hex);
        assert_eq!(frame.body, "000000000568656c6c6f");
        let text = parse(r"curl https://a.invalid --data $'line\none é'").unwrap();
        assert_eq!((text.body.as_str(), text.hex), ("line\none é", false));
    }
}
