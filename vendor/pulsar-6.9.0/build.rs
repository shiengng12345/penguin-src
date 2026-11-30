extern crate prost_build;

fn main() {
    #[cfg(feature = "protobuf-src")]
    std::env::set_var("PROTOC", protobuf_src::protoc());

    // Penguin patch: these types carry credentials, so their Debug is written
    // by hand in src/message.rs and never shows them.
    prost_build::Config::new()
        .skip_debug([
            ".pulsar.proto.CommandConnect",
            ".pulsar.proto.AuthData",
            ".pulsar.proto.CommandLookupTopic",
            ".pulsar.proto.CommandPartitionedTopicMetadata",
        ])
        .compile_protos(&["./PulsarApi.proto"], &["./"])
        .unwrap();
}
