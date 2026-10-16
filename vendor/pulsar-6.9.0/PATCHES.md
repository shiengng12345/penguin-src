# Penguin vendored `pulsar` patch

This directory is based on the crates.io `pulsar` **6.9.0** source. The
original license and copyright files remain in this directory.

Penguin uses the crate for a single-message, user-confirmed producer path.
`src/producer.rs::send_message` is intentionally changed from the upstream
reconnect-and-resend loop to one data-plane send attempt. If the connection is
disconnected or a write fails, the adapter receives the error and classifies a
possibly accepted message as `UnknownOutcome`; it must never silently send the
same application payload again.

The patch also adds `send_non_blocking_with_partition` to expose the selected
partition for a partitioned producer. Pulsar's child-topic receipt commonly
contains `-1`, so the adapter cannot infer the global partition from the
receipt alone.

Do not upgrade this dependency or remove this patch without rerunning the
Phase A response-loss, timeout, in-flight restart, and no-duplicate evidence.
