import { DacpServer, type DacpCommand, type DacpRemote } from '@sonn-audio/node-airplay';
import { createLogger } from '@/shared/logging/logger';
import type { MdnsLifecycleService } from '@/adapters/discovery/mdnsLifecycle';
import type { MdnsPort, MdnsRegistration } from '@/ports/MdnsPort';

/** What an AirPlay output needs from the remote-control endpoint. */
export interface AirplayRemotePort {
  /**
   * The DACP identity for one output. Its senders put it on every RTSP request;
   * what the receiver asks for under it goes to `onCommand`.
   */
  createRemote(onCommand: (command: DacpCommand) => void): DacpRemote;
}

/**
 * The one DACP endpoint every AirPlay output shares (#504).
 *
 * A receiver reports what is changed on the receiver itself, its volume knob,
 * remote or own app, by calling the sender back over HTTP. It finds us through
 * the `_dacp._tcp` service named in our RTSP headers, so the HTTP server and
 * the advertisement go together. Each output gets its own `Active-Remote` token,
 * which is how a call reaches the right zone.
 *
 * Nothing listens or is advertised until an AirPlay output exists, and the
 * mDNS lifecycle stops and restarts it along with the other advertisements.
 */
export class AirplayRemoteControl implements AirplayRemotePort, MdnsLifecycleService {
  private readonly log = createLogger('Output', 'AirPlayRemote');
  private readonly server = new DacpServer({
    onLog: (message) => this.log.debug('dacp', { message }),
  });

  private enabled = false;
  private remotes = 0;
  private starting: Promise<void> | null = null;
  private registration: MdnsRegistration | null = null;

  constructor(private readonly mdns: MdnsPort) {}

  public createRemote(onCommand: (command: DacpCommand) => void): DacpRemote {
    const remote = this.server.createRemote(onCommand);
    this.remotes += 1;
    this.ensureListening();
    let released = false;
    return {
      ...remote,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        remote.release();
        this.remotes -= 1;
      },
    };
  }

  public start(): void {
    this.enabled = true;
    this.ensureListening();
  }

  public stop(): void {
    this.enabled = false;
    this.registration?.stop();
    this.registration = null;
    this.server.stop();
    this.starting = null;
  }

  private ensureListening(): void {
    if (!this.enabled || this.remotes === 0 || this.starting) {
      return;
    }
    const starting = this.server
      .start()
      .then((port) => {
        if (this.starting !== starting) {
          return; // stopped while it was starting
        }
        const ad = this.server.advertisement;
        // A host of our own under `.local`, as the AirPlay receiver does (#363):
        // left to itself the responder names this machine's bare hostname, which
        // a receiver looks up in unicast DNS instead, and in a container that
        // name resolves nowhere.
        this.registration = this.mdns.publish({
          name: ad.name,
          type: ad.type,
          protocol: 'tcp',
          port,
          host: `sonn-dacp-${this.server.id.toLowerCase()}.local`,
          txt: ad.txt,
        });
        this.log.info('AirPlay remote control listening', { dacpId: this.server.id, port });
      })
      .catch((err: unknown) => {
        // Playback does not depend on it: without it a receiver's own volume
        // changes simply stay on the receiver, as before.
        this.log.warn('AirPlay remote control could not start; receiver volume changes stay on the receiver', {
          message: err instanceof Error ? err.message : String(err),
        });
        if (this.starting === starting) {
          this.starting = null;
        }
      });
    this.starting = starting;
  }
}
