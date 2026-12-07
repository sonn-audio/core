import assert from 'node:assert/strict';
import { test } from './testHarness';
import { MiniserverAlertEvents } from '../src/adapters/loxone/ws/miniserverAlertEvents';
import { AudioEventType } from '../src/domain/zones/enums';

// #494, #115: an Audio Player block only sends `audio/grouped/alarm/off/<zone>` for an event the
// Audioserver reports as running. The shape is the one the Miniserver firmware reads in
// `CMultiMediaServer2::OnEventEvent`: per item `playerid`, `mode` ("play" or anything else) and
// `type` (bell, alarm, firealarm, tts, buzzer).

function reporter() {
  const sent: any[] = [];
  const registry = { broadcastMessage: (payload: string) => void sent.push(JSON.parse(payload)) } as any;
  return { events: new MiniserverAlertEvents(registry), sent };
}

test('an alarm is reported to the Miniserver when it starts and when it ends, once each', () => {
  const { events, sent } = reporter();

  events.report(3, null);
  assert.deepEqual(sent, [], 'a zone that plays no alert has nothing to report');

  events.report(3, AudioEventType.Alarm);
  events.report(3, AudioEventType.Alarm);
  assert.deepEqual(sent, [{ event_event: [{ playerid: 3, mode: 'play', type: 'alarm' }] }]);

  events.report(3, null);
  events.report(3, null);
  assert.deepEqual(sent[1], { event_event: [{ playerid: 3, mode: 'stop', type: 'alarm' }] });
  assert.equal(sent.length, 2);
});

test('each alert goes out under the name the Miniserver compares it with', () => {
  const names: Array<[AudioEventType, string]> = [
    [AudioEventType.Bell, 'bell'],
    [AudioEventType.Buzzer, 'buzzer'],
    [AudioEventType.TTS, 'tts'],
    [AudioEventType.Alarm, 'alarm'],
    [AudioEventType.Fire, 'firealarm'],
  ];
  for (const [alert, type] of names) {
    const { events, sent } = reporter();
    events.report(1, alert);
    assert.equal(sent[0].event_event[0].type, type);
  }
});

test('an alert the Miniserver has no name for is not reported as running', () => {
  const { events, sent } = reporter();
  events.report(1, AudioEventType.UploadedFile);
  events.report(1, null);
  assert.deepEqual(sent, []);
});
