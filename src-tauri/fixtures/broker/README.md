# D0 broker simulator fixture

`broker_sim.rs` is the D0 consumer and fixture seeder, selected only with the
`broker-sim` Cargo feature. It is outside `src/bin` because Tauri CLI 2.10.1
scans that directory after filtering explicit binaries by required features.
Default product builds and packages must contain only the Penguin launcher.

Use `pnpm broker:gate` from the repository root for the canonical D0 run. The
gate checks the live broker baseline, supplies `BROKER_SIM_FIXTURE_PREFIX`,
and reconciles and cleans up its run-scoped fixture topics.

The current direct invocation from `src-tauri` is:

```sh
rtk proxy cargo run --features broker-sim --bin broker_sim -- [broker_url] [admin_url]
```

The caller must supply a unique `BROKER_SIM_FIXTURE_PREFIX` and own fixture
cleanup when invoking it directly. The source file is retained byte for byte;
its original usage header predates the opt-in feature and this relocation.
