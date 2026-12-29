import type { BeoremoteAction } from '@/application/beoremote/beoremoteMenu';
import type { LineInActivationService } from '@/application/inputs/lineInActivationService';
import type { ZoneManagerFacade } from '@/application/zones/createZoneManager';

export type BeoremoteActionDeps = {
  zoneManager: Pick<ZoneManagerFacade, 'playContent'>;
  lineIn: Pick<LineInActivationService, 'activateLineIn'>;
};

/** Starts what was chosen in a zone, from a remote's menu or in the B&O app. */
export async function startBeoremoteAction(
  deps: BeoremoteActionDeps,
  zoneId: number,
  action: BeoremoteAction,
): Promise<void> {
  switch (action.kind) {
    case 'favorite':
      await deps.zoneManager.playContent(zoneId, action.audiopath, 'favorite', {
        title: action.title ?? '',
        artist: action.artist ?? '',
        album: action.album ?? '',
        coverurl: action.coverurl ?? '',
      });
      return;
    case 'radio':
    case 'content':
      await deps.zoneManager.playContent(zoneId, action.audiopath, 'serviceplay', {
        title: action.title ?? '',
        artist: 'artist' in action ? (action.artist ?? '') : '',
        album: 'album' in action ? (action.album ?? '') : '',
        coverurl: action.coverurl ?? '',
      });
      return;
    case 'lineIn':
      // Synchronous, and deliberately not awaited into anything: the service
      // parks the zone on "no signal" until audio actually arrives.
      deps.lineIn.activateLineIn(zoneId, action.inputId);
      return;
    case 'inert':
      return;
  }
}
