export type RadioParadiseStation = {
  /** Our own id, as stored in favourites and recents (`radioparadise:<id>`): it never changes. */
  id: string;
  /** The channel number the Radio Paradise API knows the station by, which is not always our id. */
  channel: string;
  name: string;
  description: string;
  streamUrl: string;
  contentType: string;
  apiUrl: string;
  icon: string;
};

/**
 * The live streams. The FLAC ones are the `-flacm` mounts, which carry the song titles in the
 * stream; the plain `-flac` mounts are one unbroken Ogg stream that never says what it plays.
 */
export const RADIO_PARADISE_STATIONS: RadioParadiseStation[] = [
  {
    id: '0',
    channel: '0',
    name: 'Radio Paradise - Main Mix',
    description: 'Eclectic mix of music - hand-picked by real humans',
    streamUrl: 'https://stream.radioparadise.com/flacm',
    contentType: 'audio/flac',
    apiUrl: 'https://api.radioparadise.com/api/now_playing',
    icon: 'radioparadise-logo-main.png',
  },
  {
    id: '1',
    channel: '1',
    name: 'Radio Paradise - Mellow Mix',
    description: 'A mellower selection from the RP music library',
    streamUrl: 'https://stream.radioparadise.com/mellow-flacm',
    contentType: 'audio/flac',
    apiUrl: 'https://api.radioparadise.com/api/now_playing?chan=1',
    icon: 'radioparadise-logo-mellow.png',
  },
  {
    id: '2',
    channel: '2',
    name: 'Radio Paradise - Rock Mix',
    description: 'Heavier selections from the RP music library',
    streamUrl: 'https://stream.radioparadise.com/rock-flacm',
    contentType: 'audio/flac',
    apiUrl: 'https://api.radioparadise.com/api/now_playing?chan=2',
    icon: 'radioparadise-logo-rock.png',
  },
  {
    id: '3',
    channel: '3',
    name: 'Radio Paradise - Global',
    description: 'Global music and experimental selections',
    streamUrl: 'https://stream.radioparadise.com/global-flacm',
    contentType: 'audio/flac',
    apiUrl: 'https://api.radioparadise.com/api/now_playing?chan=3',
    icon: 'radioparadise-logo-global.png',
  },
  {
    id: '4',
    channel: '5',
    name: 'Radio Paradise - Beyond',
    description: 'Exploring the frontiers of improvisational music',
    streamUrl: 'https://stream.radioparadise.com/beyond-flacm',
    contentType: 'audio/flac',
    apiUrl: 'https://api.radioparadise.com/api/now_playing?chan=5',
    icon: 'radioparadise-logo-beyond.png',
  },
  {
    id: '5',
    channel: '42',
    name: 'Radio Paradise - Serenity',
    description: "Don't panic, and don't forget your towel",
    streamUrl: 'https://stream.radioparadise.com/serenity',
    contentType: 'audio/aac',
    apiUrl: 'https://api.radioparadise.com/api/now_playing?chan=42',
    icon: 'radioparadise-logo-serenity.png',
  },
];

export const RADIO_PARADISE_LABELS = new Map<string, string>(
  RADIO_PARADISE_STATIONS.map((station) => [station.id, station.name]),
);

export const RADIO_PARADISE_STREAMS = new Map<string, { streamUrl: string; nowPlayingUrl: string; channel: string }>(
  RADIO_PARADISE_STATIONS.map((station) => [
    station.id,
    {
      streamUrl: station.streamUrl,
      nowPlayingUrl: station.apiUrl,
      channel: station.channel,
    },
  ]),
);

/** By stream path, the mount without titles included: a custom station may still point at one. */
export const RADIO_PARADISE_PATH_LABELS = new Map<string, string>(
  RADIO_PARADISE_STATIONS.flatMap((station) => {
    const path = toPathKey(station.streamUrl);
    return [[path, station.name], [path.replace(/flacm$/, 'flac'), station.name]] as Array<[string, string]>;
  }),
);

function toPathKey(streamUrl: string): string {
  try {
    const url = new URL(streamUrl);
    const path = url.pathname.replace(/\/$/, '').toLowerCase();
    return path || '/';
  } catch {
    const fallback = streamUrl.trim().replace(/\/$/, '').toLowerCase();
    return fallback || '/';
  }
}
