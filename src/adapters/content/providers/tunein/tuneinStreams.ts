/** One stream of a Tune.ashx answer — only the fields the choice looks at. */
type TuneInStream = {
  url?: unknown;
  bitrate?: unknown;
  media_type?: unknown;
  /** TuneIn's own measure of how often the stream works, 0 to 100. */
  reliability?: unknown;
};

/** A stream this much less reliable than the station's best one is not worth its bitrate. */
const RELIABILITY_MARGIN = 25;
/** AAC (and HLS, which carries it) sounds like an mp3 of about one and a half times its bitrate. */
const AAC_GAIN = 1.5;

/**
 * The best stream a station has.
 *
 * TuneIn lists a station's streams in no order of quality: NPO Radio 2 starts with 63 kbps AAC and
 * has 192 kbps mp3 behind it. Equal ones keep TuneIn's order.
 */
export function pickTuneInStream(outlines: unknown[]): string | null {
  const streams = outlines
    .map((raw) => (raw ?? {}) as TuneInStream)
    .filter((stream): stream is TuneInStream & { url: string } => typeof stream.url === 'string' && stream.url !== '')
    .map((stream) => ({ url: stream.url, quality: quality(stream), reliability: toNumber(stream.reliability) }));
  const mostReliable = Math.max(0, ...streams.map((stream) => stream.reliability));
  const [best] = streams
    .filter((stream) => stream.reliability >= mostReliable - RELIABILITY_MARGIN)
    .sort((a, b) => b.quality - a.quality);
  return best?.url ?? null;
}

function quality(stream: TuneInStream): number {
  const gain = /^(aac|hls)/i.test(String(stream.media_type ?? '')) ? AAC_GAIN : 1;
  return toNumber(stream.bitrate) * gain;
}

function toNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}
