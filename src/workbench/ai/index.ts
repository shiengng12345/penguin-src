// The AI bridge in the UI. Import once at the app root: it puts AI permissions, AI activity and the SASE check into
// Settings, and gives the shell the two pieces it mounts: <SaseGate> around the app and <AiConfirmHost /> inside it.
import { registerSettingsPanels } from '../settings/settingsPanels'
import { AiAuditPanel } from './AiAuditPanel'
import { AiPermissionsPanel } from './AiPermissionsPanel'
import { SaseSettingsPanel } from './SaseSettingsPanel'

registerSettingsPanels({ aiPermissions: AiPermissionsPanel, aiAudit: AiAuditPanel, sase: SaseSettingsPanel })

export { AiConfirmHost } from './AiConfirmHost'
export { SaseGate } from './SaseGate'
