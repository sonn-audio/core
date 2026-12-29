import { discoverGoogleCastDevices } from '@/adapters/outputs/googleCast/googleCastDiscovery';

/** What the output of a Cast device itself adds to the sound, by the model it announces. */
const DELAY_MS_BY_MODEL: Record<string, number> = {
  'Google Home Mini': 90,
  'Google Nest Mini': 227,
  'Chromecast Audio': 135,
  'Google Nest Hub': 0,
  'LG SPx': 170,
};
/** For a model that is not known. */
const DEFAULT_DELAY_MS = 130;
const LOOKUP_MS = 2000;

export const delayOfCastModel = (model: string | undefined): number => DELAY_MS_BY_MODEL[model ?? ''] ?? DEFAULT_DELAY_MS;

/** The model a Cast device announces, or undefined for one that is not heard in time. */
export async function castModelAt(host: string): Promise<string | undefined> {
  const wanted = host.trim().toLowerCase();
  const device = (await discoverGoogleCastDevices(LOOKUP_MS)).find(({ address, host: name }) =>
    [address, name].some((value) => value?.toLowerCase() === wanted),
  );
  return typeof device?.txt?.md === 'string' ? device.txt.md : undefined;
}
