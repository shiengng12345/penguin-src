// The Vault module (Vault, Argo CD, Jenkins). Importing it puts their addresses and credential forms into
// Settings › 连接与凭据; the app mounts `OpsModule` for `#vault`.
import { registerSettingsPanels } from '../settings/settingsPanels'
import { OpsCredentials } from './OpsCredentials'

registerSettingsPanels({ opsCredentials: OpsCredentials })

export { OpsModule } from './OpsModule'
