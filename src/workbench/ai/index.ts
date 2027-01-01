// The AI bridge in the UI. Import once at the app root: it puts AI permissions, AI activity and the network check into
// Settings, and gives the shell <AiConfirmHost /> to mount; the rail mounts <NetworkPill />.
import { registerSettingsPanels } from '../settings/settingsPanels'
import { AiAuditPanel } from './AiAuditPanel'
import { AiPermissionsPanel } from './AiPermissionsPanel'
import { SaseSettingsPanel } from './SaseSettingsPanel'

registerSettingsPanels({ aiPermissions: AiPermissionsPanel, aiAudit: AiAuditPanel, sase: SaseSettingsPanel })

export { AiConfirmHost } from './AiConfirmHost'
export { NetworkPill } from './NetworkPopup'
export { useNetworkStatus } from './network'
