//! Serves an installed package's browser bundle at a same-origin address
//! (`/__penguin-package/<protocol>/<package>.js`). The release CSP loads scripts
//! only from 'self', never from blob:, so the page imports the bundle from here.

use std::borrow::Cow;

use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};
use tauri::{App, Assets, Context, Runtime};

const PREFIX: &str = "/__penguin-package/";

/// `(protocol, package)` from an asset path; `None` for anything else, or a
/// segment that could leave the packages directory.
fn package_of(key: &str) -> Option<(&str, &str)> {
    let rest = key.strip_prefix(PREFIX)?.strip_suffix(".js")?;
    let (protocol, name) = rest.split_once('/')?;
    let plain = |segment: &str| !segment.is_empty() && segment != "." && segment != ".." && !segment.contains('\\');
    (plain(protocol) && name.split('/').all(plain)).then_some((protocol, name))
}

struct PackageAssets<R: Runtime> {
    inner: Option<Box<dyn Assets<R>>>,
}

impl<R: Runtime> Assets<R> for PackageAssets<R> {
    fn setup(&self, app: &App<R>) {
        if let Some(inner) = &self.inner {
            inner.setup(app);
        }
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        if let Some((protocol, name)) = package_of(key.as_ref()) {
            return crate::packages::read_package_bundle(protocol.into(), name.into())
                .ok()
                .map(|bundle| Cow::Owned(bundle.into_bytes()));
        }
        self.inner.as_ref()?.get(key)
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        match &self.inner {
            Some(inner) => inner.iter(),
            None => Box::new(std::iter::empty()),
        }
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        match &self.inner {
            Some(inner) => inner.csp_hashes(html_path),
            None => Box::new(std::iter::empty()),
        }
    }
}

/// Puts the package route in front of the app's embedded assets.
pub fn install<R: Runtime>(context: &mut Context<R>) {
    let embedded = context.set_assets(Box::new(PackageAssets { inner: None }));
    context.set_assets(Box::new(PackageAssets { inner: Some(embedded) }));
}

#[cfg(test)]
mod tests {
    use super::package_of;

    #[test]
    fn only_a_plain_package_path_is_a_package() {
        assert_eq!(package_of("/__penguin-package/grpc-web/@snsoft/demo-grpc-web.js"), Some(("grpc-web", "@snsoft/demo-grpc-web")));
        assert_eq!(package_of("/__penguin-package/sdk/plain.js"), Some(("sdk", "plain")));
        for refused in [
            "/assets/index.js",
            "/__penguin-package/grpc-web/demo",
            "/__penguin-package/grpc-web.js",
            "/__penguin-package/grpc-web/../../../etc/x.js",
            "/__penguin-package/../grpc-web/x.js",
            "/__penguin-package/grpc-web/@snsoft/../x.js",
            "/__penguin-package/grpc-web/@snsoft//x.js",
            "/__penguin-package/grpc-web/a\\..\\x.js",
            "/__penguin-package//x.js",
        ] {
            assert_eq!(package_of(refused), None, "{refused}");
        }
    }
}
