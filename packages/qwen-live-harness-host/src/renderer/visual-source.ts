import type { VisualSource } from '../shared/protocol.ts';
import type { HostPublicState } from '../shared/host-api.ts';

export function visualSourceAvailable(
  state: HostPublicState,
  source: VisualSource,
): boolean {
  if (source === 'none') return true;
  const capabilities = state.capabilities;
  if (source === 'screen') {
    if (capabilities) return capabilities.screenCapture;
    return !(
      state.visualInput?.source === 'none' && !state.canSelectScreenDisplay
    );
  }
  if (source === 'camera') {
    return capabilities ? capabilities.camera : true;
  }
  return false;
}
