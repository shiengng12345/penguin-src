// WebdriverIO against the packaged app in the real macOS WKWebView, through @wdio/tauri-service's embedded provider:
// the service starts the app binary with TAURI_WEBDRIVER_PORT, and tauri-plugin-wdio-webdriver (compiled only into
// the `packaged-e2e` Cargo feature) serves W3C WebDriver from inside the app. Run it through run.mjs, which builds
// the private fixture home, the local servers and the Pulsar namespace, and sets the environment read below.
const APP = process.env.PENGUIN_PACKAGED_E2E_APP
if (!APP || !process.env.BROKER_PHASE_E_NATIVE_FIXTURE_ROOT) throw new Error('run e2e/packaged/run.mjs')

export const config = {
  runner: 'local',
  specs: ['./*.e2e.mjs'],
  maxInstances: 1,
  capabilities: [{
    browserName: 'tauri',
    'tauri:options': { application: APP },
  }],
  services: [['@wdio/tauri-service', {
    driverProvider: 'embedded',
    embeddedPort: 4445,
    startTimeout: 120_000,
    captureBackendLogs: true,
    backendLogLevel: 'warn',
    logDir: process.env.PENGUIN_PACKAGED_E2E_OUT,
  }]],
  logLevel: 'warn',
  outputDir: process.env.PENGUIN_PACKAGED_E2E_OUT,
  waitforTimeout: 20_000,
  framework: 'mocha',
  // Time only, not what is checked: on a covered (hidden) window WebKit slows each WebDriver step to about a second,
  // and adding the TLS Pulsar alone took 4m51s in a passing run (day5/packaged-e2e-review-fixes-2-broker-debug).
  mochaOpts: { ui: 'bdd', timeout: 900_000, bail: false },
  reporters: ['spec'],
}
