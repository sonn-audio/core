import { JellyfinClient, JellyfinError, normalizeServerUrl } from '@sonn-audio/node-jellyfin';
import type { StreamingServiceConfig } from '@/domain/config/types';
import {
  ProviderUnavailableError,
  unavailableReasonFor,
  type ProviderUnavailableReason,
} from '@/adapters/content/providerUnavailable';
import { readPackageVersion } from '@/shared/serverVersion';

/** What is kept of an account: the session, never the password. */
export type JellyfinAccount = Pick<
  StreamingServiceConfig,
  'jellyfinUrl' | 'jellyfinUsername' | 'jellyfinUserId' | 'jellyfinToken'
>;

function clientFor(serviceId: string, url: string, account: JellyfinAccount = {}): JellyfinClient {
  return new JellyfinClient({
    url,
    // Jellyfin keeps one session per device. The id of the account here ends in random characters,
    // so two of these servers, or two accounts on one, do not sign each other out.
    identity: { client: 'sonn', version: readPackageVersion(), device: 'sonn', deviceId: `sonn-${serviceId}` },
    token: account.jellyfinToken,
    userId: account.jellyfinUserId,
  });
}

/** One configured account on a Jellyfin server. */
export class JellyfinSourceClient {
  private readonly client: JellyfinClient | null;

  constructor(service: Pick<StreamingServiceConfig, 'id'> & JellyfinAccount) {
    const url = normalizeServerUrl(service.jellyfinUrl ?? '');
    this.client = url && service.jellyfinToken && service.jellyfinUserId ? clientFor(service.id, url, service) : null;
  }

  /**
   * Ask the server something. A server that is away or turns the account down throws the error
   * the rest of the sources use, so it is never mistaken for an empty library.
   */
  public async ask<T>(question: (client: JellyfinClient) => Promise<T>): Promise<T> {
    if (!this.client) {
      throw new ProviderUnavailableError('jellyfin', 'auth');
    }
    try {
      return await question(this.client);
    } catch (error) {
      throw error instanceof JellyfinError
        ? new ProviderUnavailableError('jellyfin', reasonOf(error), error.status)
        : error;
    }
  }
}

/** Sign in to an account that is about to be saved; what to keep of it, or what is wrong with it. */
export async function signInToJellyfin(
  serviceId: string,
  input: { url: string; username: string; password: string },
): Promise<{ account: JellyfinAccount } | { problem: { error: string; message: string } }> {
  const url = normalizeServerUrl(input.url);
  if (!url) {
    return problem('invalid-jellyfin-url', 'Enter the address of the server, such as http://nas:8096.');
  }
  if (!input.username) {
    return problem('jellyfin-credentials-required', 'Enter the user name and password of your Jellyfin account.');
  }
  const client = clientFor(serviceId, url);
  // First and apart, so that whatever else lives at a wrong address is not reported as a wrong password.
  const notJellyfin = await client.publicInfo().then(() => null, (error: unknown) => error);
  if (notJellyfin) {
    return cannotConnect(notJellyfin);
  }
  try {
    const session = await client.login(input.username, input.password);
    return {
      account: {
        jellyfinUrl: url,
        jellyfinUsername: input.username,
        jellyfinUserId: session.userId,
        jellyfinToken: session.token,
      },
    };
  } catch (error) {
    const reason = error instanceof JellyfinError ? error.reason : null;
    return reason === 'unauthorized' || reason === 'forbidden'
      ? problem('jellyfin-login-failed', 'The server refused this user name and password.')
      : cannotConnect(error);
  }
}

/** End the session of an account that was removed. A server that is away keeps it, which is no harm. */
export async function signOutOfJellyfin(service: StreamingServiceConfig): Promise<void> {
  await new JellyfinSourceClient(service).ask((client) => client.logout()).catch(() => undefined);
}

function cannotConnect(error: unknown): ReturnType<typeof problem> {
  return error instanceof JellyfinError && error.reason === 'unreachable'
    ? problem('jellyfin-unreachable', 'No answer from this address.')
    : problem('jellyfin-connection-failed', 'This address did not answer as a Jellyfin server.');
}

function problem(error: string, message: string): { problem: { error: string; message: string } } {
  return { problem: { error, message } };
}

function reasonOf(error: JellyfinError): ProviderUnavailableReason {
  return error.reason === 'unreachable' ? 'unreachable' : unavailableReasonFor(error.status ?? 500);
}
