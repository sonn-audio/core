# sonn core

**The open audio server.** sonn core is a self-hosted server that brings your music together, your own
library, streaming services, radio and line-in, and plays it in sync on the speakers you already
own. Use it for multiroom audio in the whole house, or as a music server for the apps and devices
you already have.

**Fully integrated with Loxone and Home Assistant.** With Loxone, sonn is the Audioserver your
Miniserver pairs with. With Home Assistant, you sign in once from sonn: your areas can be the rooms,
and every room becomes a media player there. sonn installs and connects its integration by itself.

- **Music:** local files and network shares, Spotify, Apple Music, TIDAL, Deezer, Amazon Music,
  YouTube, YouTube Music, SoundCloud, internet radio, and Subsonic, Jellyfin and Music Assistant
  servers. Streaming services use your own account.
- **Speakers:** Sonos, AirPlay, Google Cast, BluOS, Bang & Olufsen, DLNA, Snapcast, Squeezelite,
  Music Assistant players and Sendspin.
- **Play to a room from:** Spotify Connect, AirPlay, DLNA, a turntable on a line-in, or Bluetooth
  (with a Sonn Client).
- **Serve your music to:** anything that speaks DLNA, Subsonic or Jellyfin.
- **Your own hardware:** [Sonn Client](https://github.com/sonn-audio/sonn-client) turns a Raspberry Pi
  into a speaker, a line-in or a Bluetooth receiver with one command.

**Website:** [sonn-audio.github.io](https://sonn-audio.github.io/) ·
**Documentation:** [sonn-audio.github.io/docs](https://sonn-audio.github.io/docs/)

## Quick start

```bash
mkdir sonn && cd sonn
curl -LO https://raw.githubusercontent.com/sonn-audio/core/main/docker-compose.yml
docker compose up -d
```

Everything the server stores is in the `data` folder next to that file. Back it up and you have
backed up the install.

Then open `http://<server-ip>:7090`. The first run asks how you will use sonn:

- **Multiroom:** you make the rooms in sonn, or take them over from Loxone or Home Assistant.
- **Music server:** your apps and devices connect to sonn and play the music themselves.

After that you add your music and speakers from Home. You can change the choice later.

Details — docker run, bridge networking, running without Docker, ports, persistence — live in the
[install guide](https://sonn-audio.github.io/docs/install/).

## Documentation

- [What sonn is](https://sonn-audio.github.io/docs/)
- [Install](https://sonn-audio.github.io/docs/install/) and [first setup](https://sonn-audio.github.io/docs/setup/)
- [Content](https://sonn-audio.github.io/docs/content/): library, streaming services, radio, line-in
- [Rooms and speakers](https://sonn-audio.github.io/docs/zones/): outputs, grouping, the signal path
- [Sonn Client](https://sonn-audio.github.io/docs/sonn-client/): a Raspberry Pi as a speaker or input
- [Loxone](https://sonn-audio.github.io/docs/loxone/): pairing with a Miniserver
- [Access](https://sonn-audio.github.io/docs/access/): DLNA, Subsonic, network drive, MQTT
- [FAQ](https://sonn-audio.github.io/docs/faq/) and [troubleshooting](https://sonn-audio.github.io/docs/troubleshooting/)

Building on sonn? The public HTTP API is described in [INTEGRATING.md](INTEGRATING.md), also
[on the website](https://sonn-audio.github.io/docs/reference/). To run sonn core from another program, see
[docs/running-under-a-host.md](docs/running-under-a-host.md).

## Contributing

Issues and pull requests are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md). It also lists the
protocol maps for Loxone, BluOS and Spotify's Soloist.

Licensed under [Apache-2.0](LICENSE).
