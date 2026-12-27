import type { ApiEventHub } from '@/adapters/http/api/apiEventHub';
import type { GroupLookup } from '@/adapters/http/api/zoneProjection';
import type { GroupTrackerPort } from '@/ports/GroupTrackerPort';

/**
 * A group's own events on the API, beside the zone events that carry `group`: a client that
 * lists groups learns of a new one, a new leader or a group gone without reading every zone
 * (#538).
 *
 * A new leader is told by the tracker as the group coming down and up again under the same id,
 * which is one change here: no `group.removed` for a group that is still there. A group of the
 * speakers' own app is not tracked here and has no events of its own; its zones' events show it.
 */
export function publishGroupEvents(hub: ApiEventHub, tracker: GroupTrackerPort, group: GroupLookup): () => void {
  return tracker.onGroupChanged((event, leader, record) => {
    if (event === 'remove' && tracker.getGroupById(record.id)) {
      return;
    }
    const now = event === 'remove' ? null : group(leader);
    if (now && now.id === record.id) {
      hub.publishGroupEvent({ type: 'group.changed', group: now });
    } else {
      hub.publishGroupEvent({ type: 'group.removed', id: record.id });
    }
  });
}
