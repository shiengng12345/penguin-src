import { mergeConfig } from 'vite';
import ordinary from './vite.config';

// Real index.html -> main.tsx -> App, with the ordinary aliases/providers.
// This config adds only the owned observer. Never alias Tauri's invoke.
export default mergeConfig(await ordinary({command:'build',mode:'production'}), {
  base:'./',
  define:{__PHASE_E_NORMAL_OBSERVER__:'true'},
  build:{outDir:'dist-phase-e-normal',emptyOutDir:true},
});
