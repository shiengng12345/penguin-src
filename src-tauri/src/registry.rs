use crate::packages::ensure_packages_dir;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::Serialize;
use std::fs;
use std::path::Path;

const REGISTRY_AUTH_SUFFIX: &str = ":_auth=";
const REGISTRY_PROTOCOLS: [&str; 3] = ["grpc-web", "grpc", "sdk"];
const REGISTRY_NPMRC_FILE: &str = ".npmrc";
const REGISTRY_NPMRC_TMP_FILE: &str = ".npmrc.tmp";
const REGISTRY_AUTH_SEPARATOR: &str = ":";
const REGISTRY_AUTH_QUOTE: char = '"';
const REGISTRY_ERROR_SEPARATOR: &str = "; ";
const REGISTRY_INVALID_CREDENTIAL_CHARACTERS: [char; 3] = [':', '\n', '\r'];
const REGISTRY_INVALID_URL_CHARACTERS: [char; 2] = ['\n', '\r'];
const REGISTRY_EMPTY_CREDENTIAL_MESSAGE: &str = "请输入用户名和密码";
const REGISTRY_INVALID_CREDENTIAL_MESSAGE: &str = "用户名/密码不能包含 `:` `\\n` `\\r`";
const REGISTRY_EMPTY_URL_MESSAGE: &str = "请输入 Registry URL";
const REGISTRY_INVALID_URL_MESSAGE: &str = "Registry URL 必须以 http:// 或 https:// 开头";
const REGISTRY_WRITE_SUCCESS_MESSAGE: &str =
    "已保存到 ~/.npmrc（并同步 grpc-web / grpc / sdk 三个目录）";
const REGISTRY_HTTP_PREFIX: &str = "http://";
const REGISTRY_HTTPS_PREFIX: &str = "https://";
const REGISTRY_URL_TRAILING_SLASH: char = '/';
const REGISTRY_SNSOFT_SCOPE_PREFIX: &str = "@snsoft:registry=";
const REGISTRY_SNSOFT_DEV_SCOPE_PREFIX: &str = "@snsoft-dev:registry=";

#[derive(Debug, Clone, Serialize)]
pub(crate) struct ConfiguredStatus {
    configured: bool,
    username: Option<String>,
    registry_url: Option<String>,
    /// Shown on the Settings page with the rest (the owner's decision of 2026-11-24: stored values are shown).
    password: Option<String>,
}

fn registry_unconfigured_status() -> ConfiguredStatus {
    eprintln!("INFO registry_unconfigured_status - entry");
    let status = ConfiguredStatus {
        configured: false,
        username: None,
        registry_url: None,
        password: None,
    };
    eprintln!("INFO registry_unconfigured_status - exit");
    status
}

fn registry_url_has_invalid_character(value: &str) -> bool {
    eprintln!("INFO registry_url_has_invalid_character - entry");
    let has_invalid_character = value
        .chars()
        .any(|character| REGISTRY_INVALID_URL_CHARACTERS.contains(&character));
    eprintln!(
        "INFO registry_url_has_invalid_character - exit invalid={}",
        has_invalid_character
    );
    has_invalid_character
}

fn normalize_registry_url(raw: &str) -> String {
    eprintln!("INFO normalize_registry_url - entry");
    let trimmed = raw.trim();
    let already_has_trailing_slash = trimmed.ends_with(REGISTRY_URL_TRAILING_SLASH);
    // 业务原因：npm scope registry 行约定以斜线结尾，缺斜线会导致 npm 拼接路径错。
    let normalized = if already_has_trailing_slash {
        trimmed.to_string()
    } else {
        format!("{trimmed}{REGISTRY_URL_TRAILING_SLASH}")
    };
    eprintln!("INFO normalize_registry_url - exit");
    normalized
}

fn derive_registry_auth_key(registry_url: &str) -> String {
    eprintln!("INFO derive_registry_auth_key - entry");
    let url_without_scheme = registry_url
        .strip_prefix(REGISTRY_HTTPS_PREFIX)
        .or_else(|| registry_url.strip_prefix(REGISTRY_HTTP_PREFIX))
        .unwrap_or(registry_url);
    let key = format!("//{url_without_scheme}{REGISTRY_AUTH_SUFFIX}");
    eprintln!("INFO derive_registry_auth_key - exit");
    key
}

fn derive_registry_scope_lines(registry_url: &str) -> [String; 2] {
    eprintln!("INFO derive_registry_scope_lines - entry");
    let scope_main = format!("{REGISTRY_SNSOFT_SCOPE_PREFIX}{registry_url}");
    let scope_dev = format!("{REGISTRY_SNSOFT_DEV_SCOPE_PREFIX}{registry_url}");
    eprintln!("INFO derive_registry_scope_lines - exit");
    [scope_main, scope_dev]
}

// 定位 .npmrc 里「@snsoft 作用域指向的那个 registry」及其配套 _auth 凭据。
// 关键：以 @snsoft:registry= 作用域行为准（而不是抓文件里第一条 _auth 行）——
// 用户 ~/.npmrc 常常还有别的 registry（GitHub Packages、公司其他私服）的 _auth
// 行，若只取第一条就会读回别人的地址/用户名。且作用域行保留了用户配置的原始
// scheme（http/https），从这里取 URL 才不会把 https 误降级成 http。
// 返回 (带尾斜线且保留 scheme 的 registry url, base64 _auth 值)。
fn find_snsoft_registry_auth(content: &str) -> Option<(String, String)> {
    eprintln!("INFO find_snsoft_registry_auth - entry");
    let scope_url = content.lines().find_map(|line| {
        line.strip_prefix(REGISTRY_SNSOFT_SCOPE_PREFIX)
            .or_else(|| line.strip_prefix(REGISTRY_SNSOFT_DEV_SCOPE_PREFIX))
    })?;
    let normalized = normalize_registry_url(scope_url);
    // 只认「指向这个 registry 主机」的 _auth 行，忽略无关 registry 的凭据行。
    let auth_key = derive_registry_auth_key(&normalized);
    let encoded_auth = content
        .lines()
        .find_map(|line| line.strip_prefix(auth_key.as_str()))?
        .trim()
        .trim_matches(REGISTRY_AUTH_QUOTE)
        .to_string();
    if encoded_auth.is_empty() {
        eprintln!("WARN find_snsoft_registry_auth - auth 值为空");
        return None;
    }
    eprintln!("INFO find_snsoft_registry_auth - exit");
    Some((normalized, encoded_auth))
}

// 包搜索/版本查询需要「registry 地址 + 原始 base64 凭据」发请求；status 接口
// 只回用户名不回凭据，故单独提供。返回 (带尾斜线的 registry url, base64 _auth 值)。
pub(crate) fn read_registry_connection() -> Option<(String, String)> {
    eprintln!("INFO read_registry_connection - entry");
    #[cfg(any(feature = "owned-fixture-db", test))]
    if crate::app_paths::uses_owned_home() {
        #[cfg(unix)]
        return crate::app_paths::owned_io::OwnedHomeIo::from_environment()
            .ok()?
            .read_text(REGISTRY_NPMRC_FILE)
            .ok()?
            .and_then(|content| find_snsoft_registry_auth(&content));
        #[cfg(not(unix))]
        return None;
    }
    let home = crate::app_paths::home_dir()?;
    let content = fs::read_to_string(home.join(REGISTRY_NPMRC_FILE)).ok()?;
    let result = find_snsoft_registry_auth(&content);
    eprintln!(
        "INFO read_registry_connection - exit found={}",
        result.is_some()
    );
    result
}

fn registry_credential_has_invalid_character(value: &str) -> bool {
    eprintln!("INFO registry_credential_has_invalid_character - entry");
    let has_invalid_character = value
        .chars()
        .any(|character| REGISTRY_INVALID_CREDENTIAL_CHARACTERS.contains(&character));
    eprintln!(
        "INFO registry_credential_has_invalid_character - exit invalid={}",
        has_invalid_character
    );
    has_invalid_character
}

fn encode_registry_auth_value(username: &str, password: &str) -> String {
    eprintln!(
        "INFO encode_registry_auth_value - entry username={}",
        username
    );
    let credential = format!("{username}{REGISTRY_AUTH_SEPARATOR}{password}");
    let encoded = STANDARD.encode(credential);
    eprintln!("INFO encode_registry_auth_value - exit");
    encoded
}

fn read_optional_registry_npmrc(path: &Path) -> Result<String, String> {
    eprintln!(
        "INFO read_optional_registry_npmrc - entry path={}",
        path.display()
    );
    match fs::read_to_string(path) {
        Ok(content) => {
            eprintln!("INFO read_optional_registry_npmrc - exit found=true");
            Ok(content)
        }
        Err(error) => {
            let file_is_missing = error.kind() == std::io::ErrorKind::NotFound;
            // 业务原因：首次配置可能还没有 .npmrc，此时应从空文件内容开始生成。
            if file_is_missing {
                eprintln!(
                    "WARN read_optional_registry_npmrc - .npmrc 不存在，使用空内容 path={}",
                    path.display()
                );
                eprintln!("INFO read_optional_registry_npmrc - exit found=false");
                return Ok(String::new());
            }
            eprintln!(
                "ERROR read_optional_registry_npmrc - 读取 .npmrc 失败 path={} error={}",
                path.display(),
                error
            );
            Err(error.to_string())
        }
    }
}

// 业务原因：registry 配置必须写进「全局」~/.npmrc 而不是 ~/.penguin/<protocol>/.npmrc。
// 每次安装前 mirror_npmrc 都会用 ~/.npmrc 覆盖（或删除）各协议目录的本地 .npmrc；
// 配置只写本地的话，下一次安装就会被抹掉，npm 回落到公网 registry 导致 E404。
fn write_registry_npmrc_into(
    npmrc_path: &Path,
    auth_key: &str,
    auth_line: &str,
    scope_lines: &[String; 2],
) -> Result<(), String> {
    eprintln!(
        "INFO write_registry_npmrc_into - entry path={}",
        npmrc_path.display()
    );
    let dir_path = npmrc_path
        .parent()
        .ok_or_else(|| format!("npmrc 路径没有父目录: {}", npmrc_path.display()))?;
    let tmp_path = dir_path.join(REGISTRY_NPMRC_TMP_FILE);
    let content = read_optional_registry_npmrc(npmrc_path)?;
    let output = render_registry_npmrc(&content, auth_key, auth_line, scope_lines);
    fs::write(&tmp_path, output).map_err(|error| error.to_string())?;
    fs::rename(&tmp_path, npmrc_path).map_err(|error| error.to_string())?;
    eprintln!(
        "INFO write_registry_npmrc_into - exit path={}",
        npmrc_path.display()
    );
    Ok(())
}

fn render_registry_npmrc(
    content: &str,
    auth_key: &str,
    auth_line: &str,
    scope_lines: &[String; 2],
) -> String {
    let mut auth_replaced = false;
    let mut lines: Vec<String> = Vec::new();

    // 业务原因：换 Registry URL 后，旧 Nexus 主机的 _auth 行不能留在 ~/.npmrc 里
    // （这是用户全局文件，遗留凭证会一直随请求发给旧主机）。只删「旧 @snsoft scope
    // 行指向的主机」的 auth 行，用户其他工具（如 GitHub Packages）的 auth 行不动。
    let stale_auth_keys: Vec<String> = content
        .lines()
        .filter_map(|line| {
            let stale_main = line
                .strip_prefix(REGISTRY_SNSOFT_SCOPE_PREFIX)
                .filter(|_| line != scope_lines[0]);
            let stale_dev = line
                .strip_prefix(REGISTRY_SNSOFT_DEV_SCOPE_PREFIX)
                .filter(|_| line != scope_lines[1]);
            stale_main.or(stale_dev)
        })
        .map(derive_registry_auth_key)
        .collect();

    for line in content.lines() {
        let is_auth_line = line.starts_with(auth_key);
        let is_stale_snsoft_scope_line =
            line.starts_with(REGISTRY_SNSOFT_SCOPE_PREFIX) && line != scope_lines[0];
        let is_stale_snsoft_dev_scope_line =
            line.starts_with(REGISTRY_SNSOFT_DEV_SCOPE_PREFIX) && line != scope_lines[1];
        let is_stale_scope_line = is_stale_snsoft_scope_line || is_stale_snsoft_dev_scope_line;
        let is_stale_auth_line = !is_auth_line
            && stale_auth_keys
                .iter()
                .any(|key| line.starts_with(key.as_str()));
        // 业务原因：Sonatype token 轮换后必须覆盖旧 _auth 行，避免 npm 继续用失效凭证。
        if is_auth_line {
            eprintln!("WARN write_registry_npmrc_into - 替换旧 registry auth");
            lines.push(auth_line.to_string());
            auth_replaced = true;
            continue;
        }
        // 业务原因：用户改了 Registry URL 后，旧的 @snsoft scope 行还指向旧 URL，会导致 npm 路由错误，必须丢弃。
        if is_stale_scope_line {
            eprintln!("WARN write_registry_npmrc_into - 丢弃旧 scope 行");
            continue;
        }
        // 业务原因：旧 Nexus 的 _auth 行随 scope 一起丢弃，避免失效凭证残留在用户全局 .npmrc。
        if is_stale_auth_line {
            eprintln!("WARN write_registry_npmrc_into - 丢弃旧 registry auth 行");
            continue;
        }
        lines.push(line.to_string());
    }

    let auth_line_is_missing = !auth_replaced;
    // 业务原因：缺少 registry auth 行时必须补上，否则安装内部包仍会 401。
    if auth_line_is_missing {
        eprintln!("WARN write_registry_npmrc_into - 追加 registry auth");
        lines.push(auth_line.to_string());
    }

    for scope_line in scope_lines.iter().rev() {
        let scope_line_exists = lines.iter().any(|line| line == scope_line);
        let scope_line_is_missing = !scope_line_exists;
        // 业务原因：内部包作用域必须显式指向 Nexus，避免 npm 走默认公网 registry。
        if scope_line_is_missing {
            eprintln!("WARN write_registry_npmrc_into - 补齐 scope registry");
            lines.insert(0, scope_line.to_string());
        }
    }

    format!("{}\n", lines.join("\n"))
}

fn write_application_registry_npmrc(
    auth_key: &str,
    auth_line: &str,
    scope_lines: &[String; 2],
) -> Result<(), String> {
    #[cfg(any(feature = "owned-fixture-db", test))]
    if crate::app_paths::uses_owned_home() {
        #[cfg(unix)]
        {
            let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment()?;
            let content = io.read_text(REGISTRY_NPMRC_FILE)?.unwrap_or_default();
            let output = render_registry_npmrc(&content, auth_key, auth_line, scope_lines);
            return io.atomic_write(REGISTRY_NPMRC_FILE, output.as_bytes());
        }
        #[cfg(not(unix))]
        return Err("owned registry writes require Unix no-follow validation".into());
    }
    let home = crate::app_paths::home_dir().ok_or("无法定位用户主目录")?;
    write_registry_npmrc_into(
        &home.join(REGISTRY_NPMRC_FILE),
        auth_key,
        auth_line,
        scope_lines,
    )
}

#[tauri::command]
pub(crate) fn write_registry_npmrc(
    registry_url: String,
    username: String,
    password: String,
) -> Result<String, String> {
    eprintln!("INFO write_registry_npmrc - entry username={}", username);

    let registry_url_trimmed = registry_url.trim();
    let registry_url_is_empty = registry_url_trimmed.is_empty();
    // 业务原因：空 URL 无法构造 npm _auth key 与 scope 行。
    if registry_url_is_empty {
        eprintln!("WARN write_registry_npmrc - registry url 为空");
        return Err(REGISTRY_EMPTY_URL_MESSAGE.to_string());
    }

    let url_starts_with_http = registry_url_trimmed.starts_with(REGISTRY_HTTP_PREFIX);
    let url_starts_with_https = registry_url_trimmed.starts_with(REGISTRY_HTTPS_PREFIX);
    let url_scheme_is_valid = url_starts_with_http || url_starts_with_https;
    // 业务原因：限定 http/https 防止 shell 注入（npm 也只识别这两种）。
    if !url_scheme_is_valid {
        eprintln!("WARN write_registry_npmrc - registry url scheme 非法");
        return Err(REGISTRY_INVALID_URL_MESSAGE.to_string());
    }

    let url_has_invalid_character = registry_url_has_invalid_character(registry_url_trimmed);
    // 业务原因：URL 含换行会破坏 .npmrc 行结构。
    if url_has_invalid_character {
        eprintln!("WARN write_registry_npmrc - registry url 含非法字符");
        return Err(REGISTRY_INVALID_URL_MESSAGE.to_string());
    }

    let username_is_empty = username.is_empty();
    // 业务原因：空用户名无法生成有效 Nexus 凭证，必须在写盘前拒绝。
    if username_is_empty {
        eprintln!("WARN write_registry_npmrc - 用户名为空");
        return Err(REGISTRY_EMPTY_CREDENTIAL_MESSAGE.to_string());
    }

    let password_is_empty = password.is_empty();
    // 业务原因：空密码无法生成有效 Nexus 凭证，必须在写盘前拒绝。
    if password_is_empty {
        eprintln!("WARN write_registry_npmrc - 密码为空");
        return Err(REGISTRY_EMPTY_CREDENTIAL_MESSAGE.to_string());
    }

    let username_has_invalid_character = registry_credential_has_invalid_character(&username);
    // 业务原因：用户名进入 username:password 拼接格式，非法字符会破坏 npm _auth。
    if username_has_invalid_character {
        eprintln!("WARN write_registry_npmrc - 用户名包含非法字符");
        return Err(REGISTRY_INVALID_CREDENTIAL_MESSAGE.to_string());
    }

    let password_has_invalid_character = registry_credential_has_invalid_character(&password);
    // 业务原因：密码进入 username:password 拼接格式，非法字符会破坏 npm _auth。
    if password_has_invalid_character {
        eprintln!("WARN write_registry_npmrc - 密码包含非法字符");
        return Err(REGISTRY_INVALID_CREDENTIAL_MESSAGE.to_string());
    }

    let normalized_url = normalize_registry_url(registry_url_trimmed);
    let auth_key = derive_registry_auth_key(&normalized_url);
    let scope_lines = derive_registry_scope_lines(&normalized_url);
    let auth_value = encode_registry_auth_value(&username, &password);
    let auth_line = format!("{auth_key}{auth_value}");

    // 业务原因：~/.npmrc 是唯一事实来源——mirror_npmrc 在每次安装前都会用它
    // 覆盖各协议目录的 .npmrc，配置只有写在这里才能存活到下一次安装。
    write_application_registry_npmrc(&auth_key, &auth_line, &scope_lines)?;

    let mut errors: Vec<String> = Vec::new();
    for protocol in REGISTRY_PROTOCOLS {
        // ensure_packages_dir 会把刚写好的 ~/.npmrc 镜像进协议目录，让配置立即生效。
        match ensure_packages_dir(protocol.to_string()) {
            Ok(_dir) => {
                eprintln!("INFO write_registry_npmrc - protocol synced {}", protocol);
            }
            Err(error) => {
                eprintln!(
                    "ERROR write_registry_npmrc - protocol sync failed {} error={}",
                    protocol, error
                );
                errors.push(format!("{protocol}: {error}"));
            }
        }
    }

    let has_errors = !errors.is_empty();
    // 业务原因：任一协议目录同步失败都会导致安装链路仍可能 401，必须把失败明细返回给 UI。
    if has_errors {
        let joined_errors = errors.join(REGISTRY_ERROR_SEPARATOR);
        eprintln!(
            "WARN write_registry_npmrc - partial failure {}",
            joined_errors
        );
        return Err(joined_errors);
    }

    eprintln!("INFO write_registry_npmrc - exit success");
    Ok(REGISTRY_WRITE_SUCCESS_MESSAGE.to_string())
}

// 从 _auth 值（base64 的 username:password）取出用户名；解不出则 None。
fn decode_auth(encoded_auth: &str) -> Option<(String, String)> {
    let decoded_bytes = STANDARD.decode(encoded_auth).ok()?;
    let decoded_text = String::from_utf8(decoded_bytes).ok()?;
    let (username, password) = decoded_text.split_once(REGISTRY_AUTH_SEPARATOR)?;
    if username.is_empty() {
        return None;
    }
    Some((username.to_string(), password.to_string()))
}

// 纯函数：从 .npmrc 内容解析出配置状态。以 @snsoft 作用域行为准定位 registry，
// registry_url 直接来自作用域行（保留用户配置的 http/https）。可脱离 HOME 单测。
fn registry_status_from_content(content: &str) -> ConfiguredStatus {
    let (registry_url, encoded_auth) = match find_snsoft_registry_auth(content) {
        Some(pair) => pair,
        None => {
            eprintln!("WARN registry_status_from_content - 未找到 @snsoft registry 凭据");
            return registry_unconfigured_status();
        }
    };
    let (username, password) = match decode_auth(&encoded_auth) {
        Some(pair) => pair,
        None => {
            eprintln!("WARN registry_status_from_content - registry auth 无法解出用户名");
            return registry_unconfigured_status();
        }
    };
    ConfiguredStatus {
        configured: true,
        username: Some(username),
        registry_url: Some(registry_url),
        password: Some(password),
    }
}

fn read_registry_npmrc_status_inner() -> ConfiguredStatus {
    eprintln!("INFO read_registry_npmrc_status_inner - entry");
    #[cfg(any(feature = "owned-fixture-db", test))]
    if crate::app_paths::uses_owned_home() {
        #[cfg(unix)]
        return crate::app_paths::owned_io::OwnedHomeIo::from_environment()
            .ok()
            .and_then(|io| io.read_text(REGISTRY_NPMRC_FILE).ok().flatten())
            .map(|content| registry_status_from_content(&content))
            .unwrap_or_else(registry_unconfigured_status);
        #[cfg(not(unix))]
        return registry_unconfigured_status();
    }
    // 业务原因：配置的事实来源是 ~/.npmrc（协议目录里的只是镜像副本），状态必须从源头读。
    let home = match crate::app_paths::home_dir() {
        Some(home) => home,
        None => {
            eprintln!("WARN read_registry_npmrc_status_inner - 无法定位用户主目录");
            return registry_unconfigured_status();
        }
    };
    let npmrc_path = home.join(REGISTRY_NPMRC_FILE);
    let content = match fs::read_to_string(&npmrc_path) {
        Ok(content) => content,
        Err(error) => {
            eprintln!(
                "WARN read_registry_npmrc_status_inner - 无法读取 .npmrc path={} error={}",
                npmrc_path.display(),
                error
            );
            return registry_unconfigured_status();
        }
    };
    let status = registry_status_from_content(&content);
    eprintln!(
        "INFO read_registry_npmrc_status_inner - exit configured={}",
        status.configured
    );
    status
}

#[tauri::command]
pub(crate) fn read_registry_npmrc_status() -> Result<ConfiguredStatus, String> {
    eprintln!("INFO read_registry_npmrc_status - entry");
    let status = read_registry_npmrc_status_inner();
    eprintln!(
        "INFO read_registry_npmrc_status - exit configured={}",
        status.configured
    );
    Ok(status)
}

#[cfg(test)]
mod registry_auth_tests {
    use super::*;

    const TEST_USERNAME: &str = "alice";
    const TEST_PASSWORD: &str = "secret";
    const TEST_CREDENTIAL: &str = "alice:secret";

    #[test]
    fn encode_registry_auth_value_uses_username_colon_password() -> Result<(), String> {
        let encoded = encode_registry_auth_value(TEST_USERNAME, TEST_PASSWORD);
        let decoded_bytes = STANDARD
            .decode(encoded)
            .map_err(|error| error.to_string())?;
        let decoded_text = String::from_utf8(decoded_bytes).map_err(|error| error.to_string())?;
        assert_eq!(decoded_text, TEST_CREDENTIAL);
        Ok(())
    }

    #[test]
    fn derive_registry_auth_key_strips_http_scheme() {
        let key = derive_registry_auth_key("http://sonatype.client88.me/repository/npm_hosted/");
        assert_eq!(key, "//sonatype.client88.me/repository/npm_hosted/:_auth=");
    }

    #[test]
    fn derive_registry_auth_key_strips_https_scheme() {
        let key = derive_registry_auth_key("https://nexus.example.com/repo/");
        assert_eq!(key, "//nexus.example.com/repo/:_auth=");
    }

    #[test]
    fn derive_registry_scope_lines_uses_both_scopes() {
        let lines =
            derive_registry_scope_lines("http://sonatype.client88.me/repository/npm_hosted/");
        assert_eq!(
            lines[0],
            "@snsoft:registry=http://sonatype.client88.me/repository/npm_hosted/"
        );
        assert_eq!(
            lines[1],
            "@snsoft-dev:registry=http://sonatype.client88.me/repository/npm_hosted/"
        );
    }

    // Regression: status/connection used to grab the FIRST `//...:_auth=` line
    // in ~/.npmrc regardless of which registry it belonged to. A user whose
    // .npmrc also holds an unrelated registry's _auth (GitHub Packages, another
    // private feed) got that OTHER registry's URL + username echoed back into
    // Settings — so "配置不到对的 registry/username". We must correlate the auth
    // line to the @snsoft scope registry, not just take whichever comes first.
    #[test]
    fn status_ignores_unrelated_leading_auth_line() {
        // alice:secret encoded — the snsoft credential we actually configured.
        let snsoft_auth = encode_registry_auth_value(TEST_USERNAME, TEST_PASSWORD);
        let content = format!(
            "//npm.pkg.github.com/:_auth=b3RoZXI6b3RoZXI=\n\
             @snsoft:registry=http://sonatype.client88.me/repository/npm_hosted/\n\
             @snsoft-dev:registry=http://sonatype.client88.me/repository/npm_hosted/\n\
             //sonatype.client88.me/repository/npm_hosted/:_auth={snsoft_auth}\n",
        );
        let status = registry_status_from_content(&content);
        assert!(status.configured, "should be configured: {content:?}");
        assert_eq!(status.username.as_deref(), Some(TEST_USERNAME));
        assert_eq!(
            status.registry_url.as_deref(),
            Some("http://sonatype.client88.me/repository/npm_hosted/"),
            "picked the wrong (unrelated) registry"
        );
    }

    // Regression: the URL was always reconstructed with an http:// prefix, so a
    // user who configured an https:// registry saw it silently downgraded to
    // http:// on reload (and package search then hit the wrong scheme). The
    // scope line preserves the real scheme — read the URL from there.
    #[test]
    fn status_preserves_https_scheme() {
        let auth = encode_registry_auth_value(TEST_USERNAME, TEST_PASSWORD);
        let content = format!(
            "@snsoft:registry=https://nexus.example.com/repo/\n\
             //nexus.example.com/repo/:_auth={auth}\n",
        );
        let status = registry_status_from_content(&content);
        assert_eq!(
            status.registry_url.as_deref(),
            Some("https://nexus.example.com/repo/"),
            "https downgraded to http"
        );
        assert_eq!(status.username.as_deref(), Some(TEST_USERNAME));
    }

    #[test]
    fn find_snsoft_registry_auth_matches_scope_host_and_preserves_scheme() {
        let auth = encode_registry_auth_value(TEST_USERNAME, TEST_PASSWORD);
        let content = format!(
            "//other.example.com/:_auth=b3RoZXI6b3RoZXI=\n\
             @snsoft:registry=https://nexus.example.com/repo/\n\
             //nexus.example.com/repo/:_auth={auth}\n",
        );
        let (url, encoded) = find_snsoft_registry_auth(&content).expect("expected snsoft creds");
        assert_eq!(url, "https://nexus.example.com/repo/");
        assert_eq!(encoded, auth);
    }

    #[test]
    fn status_unconfigured_when_scope_line_missing() {
        // Only an unrelated registry's auth — no @snsoft scope → not configured.
        let content = "//npm.pkg.github.com/:_auth=b3RoZXI6b3RoZXI=\n";
        assert!(!registry_status_from_content(content).configured);
    }

    // Regression test for the adrianchong E404: registry settings used to be
    // written ONLY into ~/.penguin/<protocol>/.npmrc, which mirror_npmrc
    // clobbers (or deletes) from ~/.npmrc on every install. The fix writes
    // settings into the GLOBAL npmrc so the mirror propagates them instead
    // of wiping them.
    #[test]
    fn write_into_global_then_mirror_preserves_registry_config() {
        let dir = registry_scratch_dir("survive-mirror");
        let global = dir.join("home.npmrc");
        let local = dir.join("local.npmrc");
        let url = "http://nexus.example.com/repo/";
        let auth_key = derive_registry_auth_key(url);
        let auth_line = format!(
            "{auth_key}{}",
            encode_registry_auth_value(TEST_USERNAME, TEST_PASSWORD)
        );
        let scope_lines = derive_registry_scope_lines(url);

        write_registry_npmrc_into(&global, &auth_key, &auth_line, &scope_lines)
            .expect("write into global npmrc");
        crate::packages::mirror_npmrc(&global, &local);

        let local_content = fs::read_to_string(&local).expect("local npmrc after mirror");
        assert!(
            local_content.contains("@snsoft:registry=http://nexus.example.com/repo/"),
            "scope line lost after mirror: {local_content:?}"
        );
        assert!(
            local_content.contains(&auth_line),
            "auth line lost after mirror: {local_content:?}"
        );
    }

    #[test]
    fn write_into_creates_file_when_missing() {
        let dir = registry_scratch_dir("create");
        let npmrc = dir.join("home.npmrc");
        let url = "http://nexus.example.com/repo/";
        let auth_key = derive_registry_auth_key(url);
        let auth_line = format!(
            "{auth_key}{}",
            encode_registry_auth_value(TEST_USERNAME, TEST_PASSWORD)
        );
        let scope_lines = derive_registry_scope_lines(url);

        write_registry_npmrc_into(&npmrc, &auth_key, &auth_line, &scope_lines)
            .expect("write into fresh npmrc");

        let content = fs::read_to_string(&npmrc).expect("npmrc created");
        assert!(
            content.contains(&scope_lines[0]),
            "missing scope: {content:?}"
        );
        assert!(
            content.contains(&scope_lines[1]),
            "missing dev scope: {content:?}"
        );
        assert!(content.contains(&auth_line), "missing auth: {content:?}");
    }

    #[test]
    fn write_into_replaces_stale_lines_and_keeps_unrelated_ones() {
        let dir = registry_scratch_dir("merge");
        let npmrc = dir.join("home.npmrc");
        fs::write(
            &npmrc,
            "registry=https://registry.npmjs.org/\n\
             @snsoft:registry=http://old.example.com/repo/\n\
             @snsoft-dev:registry=http://old.example.com/repo/\n\
             //old.example.com/repo/:_auth=b2xkOm9sZA==\n",
        )
        .unwrap();
        let url = "http://new.example.com/repo/";
        let auth_key = derive_registry_auth_key(url);
        let auth_line = format!(
            "{auth_key}{}",
            encode_registry_auth_value(TEST_USERNAME, TEST_PASSWORD)
        );
        let scope_lines = derive_registry_scope_lines(url);

        write_registry_npmrc_into(&npmrc, &auth_key, &auth_line, &scope_lines)
            .expect("merge into existing npmrc");

        let content = fs::read_to_string(&npmrc).unwrap();
        assert!(
            content.contains("registry=https://registry.npmjs.org/"),
            "unrelated line dropped: {content:?}"
        );
        assert!(
            !content.contains("old.example.com"),
            "stale scope line survived: {content:?}"
        );
        assert!(
            content.contains(&scope_lines[0]),
            "missing scope: {content:?}"
        );
        assert!(content.contains(&auth_line), "missing auth: {content:?}");
    }

    fn registry_scratch_dir(label: &str) -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let pid = std::process::id();
        let dir = std::env::temp_dir().join(format!("penguin-registry-{label}-{pid}-{n}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    #[test]
    fn normalize_registry_url_appends_trailing_slash() {
        let normalized = normalize_registry_url("http://nexus.example.com/repo");
        assert_eq!(normalized, "http://nexus.example.com/repo/");
    }

    #[test]
    fn normalize_registry_url_preserves_trailing_slash() {
        let normalized = normalize_registry_url("http://nexus.example.com/repo/");
        assert_eq!(normalized, "http://nexus.example.com/repo/");
    }
}
