// scripts/broker-console-p0/load-optional.mjs
// A probe module is "absent" only when Node cannot find THAT exact file (err.url is the URL of
// the module that failed to resolve). If the module exists but one of its own imports is missing,
// err.url differs and the error is rethrown.
export async function loadOptional(file, exportName, base = import.meta.url) {
  const url = new URL(`./${file}`, base).href;
  try {
    return (await import(url))[exportName];
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND" && err.url === url) return [];
    throw err;
  }
}
