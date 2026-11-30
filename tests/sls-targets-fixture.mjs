// Test data only: SLS targets the log-investigation tests plan against. Penguin ships none (it is a product: the owner
// sets each site × environment's SLS logstores in Settings › 站点与环境, and list_sls_targets reads them from the app).
export const SLS_TARGETS = [
  { targetId: "fpms-qat", environment: "qat", aliases: ["qat", "fpms-qat"], regionId: "ap-southeast-1", project: "platform-qat-aliyun-logs", logstore: "platform-fpms-qat", services: ["fpms"], enabled: true, source: "config" },
  { targetId: "fpms-uat", environment: "uat", aliases: ["uat", "fpms-uat"], regionId: "ap-southeast-1", project: "platform-uat-aliyun-logs", logstore: "platform-fpms-uat", services: ["fpms"], enabled: true, source: "config" },
  { targetId: "fpms-prod", environment: "prod", aliases: ["prod", "production", "fpms-prod"], regionId: "ap-southeast-1", project: "platform-prod-aliyun-logs", logstore: "platform-fpms-prod", services: ["fpms"], enabled: true, source: "config" },
  { targetId: "brazil-uat", environment: "uat", aliases: ["brazil-uat"], regionId: "us-west-1", project: "platform-test-brazil", logstore: "brazil-uat", services: ["brazil"], enabled: true, source: "config" },
  { targetId: "brazil-uat-v2", environment: "uat", aliases: ["brazil-uat-v2"], regionId: "us-west-1", project: "platform-test-brazil", logstore: "brazil-uat-v2", services: ["brazil"], enabled: true, source: "config" },
  { targetId: "newport-uat", environment: "uat", aliases: ["newport-uat", "newport"], regionId: "ap-southeast-1", project: "platform-uat-aliyun-logs", logstore: "platform-newport-uat", services: ["newport"], enabled: true, source: "config" },
];
