/**
 * BluOS replies used by the BluOS tests.
 *
 * Three kinds, kept apart because they prove different things:
 *
 * - CAPTURED_*: real replies from a NAD M10 V3 (firmware 4.18.26), sanitised: the address is a
 *   documentation address (RFC 5737), the MAC a documentation MAC (RFC 7042), the player and
 *   playlist names generic, and service-side identifiers replaced. Structure, element order and
 *   every other value are as the player sent them.
 * - DOC_*: the examples of the BluOS Custom Integration API 1.7, for the shapes this player has
 *   not shown yet (a play queue, streaming-radio actions, a group).
 * - SYNTHETIC_*: built from the documented fields, for edge cases (fixed volume, mute).
 */

/** Radio (Airable) started from the BluOS app: a stream, not the play queue; Dirac on. */
export const CAPTURED_STATUS_RADIO_STREAM =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<status etag="4cf2827ce9e633936dd3cafa71d48b5b"><canMovePlayback>true</canMovePlayback><canSeek>0</canSeek>' +
  '<cursor>-21</cursor><db>-50.3</db><dirac>1</dirac><image>http://static.airable.io/49/79/555781.png</image>' +
  '<indexing>0</indexing><mid>11</mid><mode>1</mode><mute>0</mute><pid>463</pid>' +
  '<preset_id>https://0000000000.airable.io/radio/action/REDACTED</preset_id>' +
  '<preset_url>Airable:radio:https://0000000000.airable.io/radio/station/1111111111111111</preset_url>' +
  '<prid>0</prid><quality>128</quality><repeat>2</repeat><secs>1827</secs><service>Airable</service>' +
  '<serviceIcon>/Sources/images/BluOSRadioIcon.png</serviceIcon><serviceName>Radio</serviceName>' +
  '<serviceType>RadioService</serviceType><shuffle>0</shuffle><sid>6</sid><sleep></sleep><song>0</song>' +
  '<state>stream</state><stationImage>http://static.airable.io/49/79/555781.png</stationImage>' +
  '<streamFormat>AAC 128 kb/s</streamFormat>' +
  '<streamUrl>Airable:radio:https://0000000000.airable.io/radio/station/1111111111111111</streamUrl>' +
  '<syncStat>11</syncStat><title1>RFM - Le Meilleur De La Musique</title1>' +
  '<twoline_title1>RFM - Le Meilleur De La Musique</twoline_title1><volume>33</volume></status>';

/**
 * AirPlay from a phone to the player: a stream with next/previous as `/Action` URLs in the
 * documented `action=` form, a track length but no seek, and artwork as a path on the player
 * (served over HTTP on the API port). Track and artwork names replaced.
 */
export const CAPTURED_STATUS_AIRPLAY =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<status etag="af8b31189b9c654754773195721aaace"><actions><action name="back" url="/Action?service=AirPlay&amp;action=Previous">' +
  '</action><action name="skip" url="/Action?service=AirPlay&amp;action=Next"></action></actions><artist>Some Artist</artist>' +
  '<canSeek>0</canSeek><currentImage>/var/data/airplay/images/p01_0000000000000000.jpg</currentImage><cursor>-21</cursor>' +
  '<db>-40.7</db><dirac>1</dirac><image>/var/data/airplay/images/p01_0000000000000000.jpg</image><indexing>0</indexing>' +
  '<mid>11</mid><mode>1</mode><mute>0</mute><pid>463</pid><prid>0</prid><repeat>2</repeat><secs>267</secs>' +
  '<service>AirPlay</service><serviceIcon>/images/capture/ic_opticalinput.png</serviceIcon><serviceName>AirPlay</serviceName>' +
  '<serviceType>Endpoint</serviceType><shuffle>0</shuffle><sid>6</sid><sleep></sleep><song>0</song><state>stream</state>' +
  '<stationImage>/images/capture/ic_opticalinput.png</stationImage><streamUrl>AirPlay:airplay_pcm01:pcm/44100/16/2/1</streamUrl>' +
  '<syncStat>19</syncStat><title1>Some Artist - Some Title &#39;Edit&#39;</title1><totlen>412</totlen>' +
  '<twoline_title1>Some Artist - Some Title &#39;Edit&#39;</twoline_title1><volume>49</volume></status>';

/** The same AirPlay session muted with `/Volume?mute=1`: level 0, -100 dB, the level to restore kept. */
export const CAPTURED_STATUS_AIRPLAY_MUTED =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<status etag="7e62b7e5cee428d06b9141ea59e4a263"><actions><action name="back" url="/Action?service=AirPlay&amp;action=Previous">' +
  '</action><action name="skip" url="/Action?service=AirPlay&amp;action=Next"></action></actions><artist>Some Artist</artist>' +
  '<canSeek>0</canSeek><currentImage>/var/data/airplay/images/p01_1111111111111111.jpg</currentImage><cursor>-21</cursor>' +
  '<db>-100</db><dirac>1</dirac><image>/var/data/airplay/images/p01_1111111111111111.jpg</image><indexing>0</indexing>' +
  '<mid>11</mid><mode>1</mode><mute>1</mute><muteDb>-40.7</muteDb><muteVolume>49</muteVolume><pid>463</pid><prid>0</prid>' +
  '<repeat>2</repeat><secs>44</secs><service>AirPlay</service><serviceIcon>/images/capture/ic_opticalinput.png</serviceIcon>' +
  '<serviceName>AirPlay</serviceName><serviceType>Endpoint</serviceType><shuffle>0</shuffle><sid>6</sid><sleep></sleep>' +
  '<song>0</song><state>stream</state><stationImage>/images/capture/ic_opticalinput.png</stationImage>' +
  '<streamUrl>AirPlay:airplay_pcm01:pcm/44100/16/2/1</streamUrl><syncStat>24</syncStat><title1>Some Title</title1>' +
  '<title2>Some Artist</title2><totlen>189</totlen><twoline_title1>Some Title</twoline_title1>' +
  '<twoline_title2>Some Artist</twoline_title2><volume>0</volume></status>';

/**
 * AirPlay between two tracks (after `/Action?…action=Next`): a passing `pause` with a blank
 * title and a made-up 20 s length, for about ten seconds, before the next track arrives.
 */
export const CAPTURED_STATUS_AIRPLAY_TRACK_CHANGE =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<status etag="0505d5917e23993180f27a19b2f8fb3f"><actions><action name="back" url="/Action?service=AirPlay&amp;action=Previous">' +
  '</action><action name="skip" url="/Action?service=AirPlay&amp;action=Next"></action></actions><canSeek>0</canSeek>' +
  '<currentImage>/var/data/airplay/images/p01_0000000000000000.jpg</currentImage><cursor>-21</cursor><db>-40.7</db>' +
  '<dirac>1</dirac><image>/var/data/airplay/images/p01_0000000000000000.jpg</image><indexing>0</indexing><mid>11</mid>' +
  '<mode>1</mode><mute>0</mute><pid>463</pid><prid>0</prid><repeat>2</repeat><secs>0</secs><service>AirPlay</service>' +
  '<serviceIcon>/images/capture/ic_opticalinput.png</serviceIcon><serviceName>AirPlay</serviceName><serviceType>Endpoint</serviceType>' +
  '<shuffle>0</shuffle><sid>6</sid><sleep></sleep><song>0</song><state>pause</state>' +
  '<stationImage>/images/capture/ic_opticalinput.png</stationImage><streamUrl>AirPlay:airplay_pcm01:pcm/44100/16/2/1</streamUrl>' +
  '<syncStat>19</syncStat><title1> </title1><totlen>20</totlen><twoline_title1> </twoline_title1><volume>49</volume></status>';

/**
 * Spotify Connect from the Spotify app, on the first track the session played: a stream whose
 * `skip` carries an `/Action` URL (`action=` first, unlike AirPlay) but whose `back` carries none,
 * seekable with a length, artwork on Spotify's CDN, and a context-menu "Add preset" item whose URL
 * is a `/SetPreset` request. Track, album, artwork and playlist names and ids replaced.
 */
export const CAPTURED_STATUS_SPOTIFY =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<status etag="dbf163cf937b3cffb929da94e1dff73a"><actions><action name="contextMenuItem" text="Open Spotify app" ' +
  'icon="/Sources/images/SpotifyIcon.png" androidPackage="com.spotify.music" androidAction="android.intent.action.VIEW" ' +
  'iosApp="spotify:open" itunesUrl="https://itunes.apple.com/ex/app/spotify/id324684580" desktopApp="spotify:open" ' +
  'desktopInstall="https://spotify.com/download"></action><action name="back"></action>' +
  '<action name="skip" url="/Action?action=Next&amp;service=Spotify"></action><action name="cmItem" ' +
  'url="/SetPreset?image=%2FSources%2Fimages%2FSpotifyIcon.png&amp;name=Spotify%3A+Some+Playlist&amp;' +
  'url=Spotify%3Apreset%3Aspotify%3Aplaylist%3A0000000000000000000000%2F-1" type="preset" displayName="Add preset"></action>' +
  '</actions><album>Some Album</album><artist>Some Artist</artist><canSeek>1</canSeek>' +
  '<currentImage>https://i.scdn.co/image/0000000000000000000000000000000000000000</currentImage><cursor>3</cursor>' +
  '<db>-56.9</db><dirac>1</dirac><image>https://i.scdn.co/image/0000000000000000000000000000000000000000</image>' +
  '<indexing>0</indexing><mid>11</mid><mode>1</mode><mute>0</mute><noCoverBackground>true</noCoverBackground><pid>467</pid>' +
  '<prid>0</prid><quality>cd</quality><repeat>2</repeat><secs>27</secs><service>Spotify</service>' +
  '<serviceIcon>/Sources/images/SpotifyIcon.png</serviceIcon><serviceName>Spotify</serviceName><serviceType>Endpoint</serviceType>' +
  '<shuffle>0</shuffle><sid>6</sid><sleep></sleep><song>0</song><state>stream</state>' +
  '<stationImage>/Sources/images/SpotifyIcon.png</stationImage><streamUrl>Spotify:spotify_pcm01:pcm/44100/16/2/4</streamUrl>' +
  '<syncStat>111</syncStat><title1>Some Title</title1><title2>Some Artist</title2><title3>Some Album</title3>' +
  '<totlen>142</totlen><twoline_title1>Some Title</twoline_title1>' +
  '<twoline_title2>Some Artist • Some Album</twoline_title2><volume>22</volume></status>';

/** `back` as the player handed it out from the second track of the same Spotify session on. */
export const CAPTURED_SPOTIFY_BACK_ACTION = '<action name="back" url="/Action?action=Previous&amp;service=Spotify"></action>';

/** Stopped with nothing loaded (after `/Stop` ended the AirPlay session): no service, no title, and no streamUrl. */
export const CAPTURED_STATUS_IDLE =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<status etag="ab27d032a9cf38603cd98baed2cf761d"><canMovePlayback>true</canMovePlayback><canSeek>0</canSeek><cursor>-21</cursor>' +
  '<db>-40.7</db><dirac>1</dirac><indexing>0</indexing><mid>11</mid><mode>1</mode><mute>0</mute><pid>463</pid><prid>0</prid>' +
  '<repeat>2</repeat><secs>0</secs><shuffle>0</shuffle><sid>6</sid><sleep></sleep><song>0</song><state>stop</state>' +
  '<syncStat>26</syncStat><volume>49</volume></status>';

/**
 * A stream URL given with `/Play?url=`: the M10 playing chunked FLAC 16/44.1 as sonn serves it,
 * from a stand-in server on the LAN. `service` `http`, the URL as given in `streamUrl`, no title,
 * `quality` and `streamFormat` from the stream itself. The address and zone are the test zone's.
 */
export const CAPTURED_STATUS_HTTP_STREAM_URL = 'http://192.0.2.20:7090/streams/7/current.flac?prime=s1';
export const CAPTURED_STATUS_HTTP_STREAM =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<status etag="00aa668345ee1ee40b6b62ada55243cb"><canMovePlayback>true</canMovePlayback><canSeek>0</canSeek><cursor>3</cursor>' +
  '<db>-51.5</db><dirac>1</dirac><indexing>0</indexing><mid>11</mid><mode>1</mode><mute>0</mute><pid>467</pid><prid>0</prid>' +
  '<quality>cd</quality><repeat>2</repeat><secs>23</secs><service>http</service><shuffle>0</shuffle><sid>6</sid><sleep></sleep>' +
  '<song>0</song><state>stream</state><streamFormat>FLAC 16/44.1</streamFormat>' +
  `<streamUrl>${CAPTURED_STATUS_HTTP_STREAM_URL}</streamUrl><syncStat>173</syncStat><volume>31</volume></status>`;

export const CAPTURED_SYNCSTATUS_STANDALONE =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<SyncStatus etag="11" syncStat="11" version="4.18.26" id="192.0.2.10:11000" db="-50.3" volume="33" ' +
  'name="Living Room" model="M10v3" modelName="M10 V3" class="streamer-amplifier" icon="/images/players/M10_nt.png" ' +
  'brand="NAD" schemaVersion="36" initialized="true" mac="00:00:5E:00:53:01"><zoneOptions>' +
  '<option canHaveCentre="true" zoneMaster="true">front</option><option zoneMaster="true">side</option></zoneOptions>' +
  '<bluetoothOutput></bluetoothOutput></SyncStatus>';

export const CAPTURED_VOLUME =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<volume db="-50.3" offsetDb="16" mute="0" etag="180dbd7fef6e33464e9eaf131f5aa7ef" source="">33</volume>';

export const CAPTURED_PRESETS = `<?xml version="1.0" encoding="UTF-8"?>
<presets prid="0">
  <preset id="1" name="FIP" url="Airable:radio:https://0000000000.airable.io/radio/station/2222222222222222" image="http://static.airable.io/79/52/231493.png"></preset>
  <preset id="2" name="The Main Mix" url="RadioParadise:/0:20" image="https://img.radioparadise.com/channels/0/0/cover_512x512/0.jpg"></preset>
  <preset id="5" name="RTS Couleur 3" url="TuneIn:s15474" image="http://cdn-profiles.tunein.com/s15474/images/logog.png?t=638739269780000000"></preset>
</presets>`;

/** API 2.1 example: a Deezer track from the play queue, paused, seekable. */
export const DOC_STATUS_QUEUE_PAUSED = `<status etag="4e266c9fbfba6d13d1a4d6ff4bd2e1e6">
<album>÷ (Deluxe)</album>
<artist>Ed Sheeran</artist>
<canMovePlayback>true</canMovePlayback>
<canSeek>1</canSeek>
<cursor>159</cursor>
<fn>Deezer:142986206</fn>
<image>/Artwork?service=Deezer&amp;songid=Deezer%3A142986206</image>
<indexing>0</indexing>
<mid>187</mid>
<mode>1</mode>
<name>Perfect</name>
<pid>1054</pid>
<prid>0</prid>
<quality>320000</quality>
<repeat>2</repeat>
<service>Deezer</service>
<serviceIcon>/Sources/images/DeezerIcon.png</serviceIcon>
<shuffle>0</shuffle>
<sid>8</sid>
<sleep/>
<song>19</song>
<state>pause</state>
<streamFormat>MP3 320 kb/s</streamFormat>
<syncStat>5</syncStat>
<title1>Perfect</title1>
<title2>Ed Sheeran</title2>
<title3>÷ (Deluxe)</title3>
<totlen>263</totlen>
<volume>4</volume>
<secs>35</secs>
</status>`;

/** API 4.8 example: streaming radio (Slacker) with skip/love/ban actions but no back. */
export const DOC_STATUS_RADIO_ACTIONS = `<status etag="aa11">
<state>stream</state>
<service>Slacker</service>
<streamUrl>Slacker:station</streamUrl>
<title1>Some track</title1>
<title2>Some artist</title2>
<volume>20</volume>
<actions>
  <action name="back"/>
  <action name="skip" url="/Action?service=Slacker&amp;skip=4799148"/>
  <action icon="/images/loveban/love.png" name="love" notification="Track marked as favorite" state="-1" text="Love" url="/Action?service=Slacker&amp;love=4799148"/>
  <action icon="/images/loveban/ban.png" name="ban" notification="Track banned from this station" state="-1" text="Ban" url="/Action?service=Slacker&amp;ban=4799148"/>
</actions>
</status>`;

/** API 2.2 example: the primary of a group of three. */
export const DOC_SYNCSTATUS_GROUP_PRIMARY = `<SyncStatus icon="/images/players/P300_nt.png" volume="4" modelName="PULSE" name="PULSE-0278" model="P300" brand="Bluesound" etag="23" outlevel="-62.9" schemaVersion="25" initialized="true" group="PULSE-0278 + 2" syncStat="23" id="192.0.2.100:11000" mac="00:00:5E:00:53:02">
  <slave port="11000" id="192.0.2.153"/>
  <slave port="11000" id="192.0.2.234"/>
</SyncStatus>`;

/** API 2.2: a secondary player, whose /Status mirrors the primary's. */
export const SYNTHETIC_SYNCSTATUS_SECONDARY = `<SyncStatus volume="12" db="-60" name="Kitchen" model="P300" modelName="PULSE" brand="Bluesound" etag="7" syncStat="7" schemaVersion="25" initialized="true" id="192.0.2.153:11000" mac="00:00:5E:00:53:03">
  <master port="11000" reconnecting="true">192.0.2.100</master>
</SyncStatus>`;

/** API 3.4: the answer to a mute, carrying the level unmuting restores. */
export const DOC_VOLUME_MUTED =
  '<volume muteDb="-43.1" db="-100" muteVolume="11" mute="1" offsetDb="0" etag="2105bed56563d9da46942a696cfadd63">0</volume>';

/** API 2.1: `volume` -1 means the player's volume is fixed. */
export const SYNTHETIC_STATUS_FIXED_VOLUME = `<status etag="fx1"><state>play</state><volume>-1</volume><db>0</db><title1>Line In</title1><streamUrl>Capture:input0</streamUrl></status>`;

/** A muted player playing from the queue. */
export const SYNTHETIC_STATUS_MUTED = `<status etag="mu1"><state>play</state><volume>0</volume><db>-100</db><mute>1</mute><muteVolume>27</muteVolume><muteDb>-38.5</muteDb><title1>T</title1><totlen>200</totlen><secs>10</secs><canSeek>1</canSeek></status>`;

/** Replace the etag of a /Status reply, to model the player answering a long poll. */
export function withEtag(xml: string, etag: string): string {
  return xml.replace(/<status etag="[^"]*"/, `<status etag="${etag}"`);
}

/** Replace the text of one /Status element. */
export function withElement(xml: string, name: string, value: string): string {
  const pattern = new RegExp(`<${name}>[^<]*</${name}>`);
  if (!pattern.test(xml)) throw new Error(`fixture has no <${name}>`);
  return xml.replace(pattern, `<${name}>${value}</${name}>`);
}
