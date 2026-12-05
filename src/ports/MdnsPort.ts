export type MdnsServiceRecord = {
  name?: string;
  host?: string;
  port: number;
  addresses?: string[];
  txt?: Record<string, unknown>;
  type?: string;
  protocol?: string;
};

export type MdnsPublishOptions = {
  name?: string;
  type: string;
  protocol?: 'tcp' | 'udp';
  port: number;
  host?: string;
  /**
   * The exact addresses to publish for {@link host}, when the caller knows which one it wants a
   * client to use. Defaults to every address of this machine that is not a container bridge.
   */
  addresses?: string[];
  txt?: Record<string, string>;
};

export type MdnsBrowseOptions = {
  type: string;
  protocol?: 'tcp' | 'udp';
};

export type MdnsRegistration = {
  stop: () => void;
};

export type MdnsBrowser = {
  stop: () => void;
};

export interface MdnsPort {
  publish: (options: MdnsPublishOptions) => MdnsRegistration;
  /**
   * Watch for services of a type. `onService` hears each one announced or updated, and
   * `onRemoved` each one withdrawn (an mDNS goodbye), after which an announcement of it
   * comes through `onService` again.
   */
  browse: (
    options: MdnsBrowseOptions,
    onService: (service: MdnsServiceRecord) => void,
    onRemoved?: (service: MdnsServiceRecord) => void,
  ) => MdnsBrowser;
  shutdown: () => void;
}
