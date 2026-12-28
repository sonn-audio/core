import { readPackageVersion } from '@/shared/serverVersion';

/**
 * Who makes our UPnP devices, the same on the media server and on every renderer.
 *
 * Stated in full: whatever is left out is filled in by the UPnP library with its own name, and a
 * controller then lists the house's server as a piece of software nobody installed.
 */
export function upnpIdentity(modelName: string, modelDescription: string): {
  manufacturer: string;
  manufacturerUrl: string;
  modelName: string;
  modelNumber: string;
  modelDescription: string;
} {
  return {
    manufacturer: 'Sonn Audio',
    manufacturerUrl: 'https://sonn-audio.github.io',
    modelName,
    modelNumber: readPackageVersion(),
    modelDescription,
  };
}
