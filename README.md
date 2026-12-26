# live-translator-agent

macOS daemon that captures microphone audio and streams it to a
[live-translator-node](https://github.com/Pzharyuk/live-translator-node) backend via Socket.IO.

When a broadcast is active the daemon records 16 kHz / 16-bit mono PCM from your default mic,
encodes it as base64 chunks, and emits them over a persistent socket connection so the server
can transcribe and translate in real-time.

## Install via Homebrew (recommended)

```sh
brew tap Pzharyuk/tools
brew install live-translator-agent
```

Create your config file, then start the service:

```sh
mkdir -p ~/.config/live-translator-agent
cat > ~/.config/live-translator-agent/config.json << 'EOF'
{
  "serverUrl": "https://translate.onit.systems",
  "label": "My Mac",
  "agentPsk": "paste-the-server-PSK-here"
}
EOF

brew services start live-translator-agent
```

The agent starts automatically on login and restarts if it crashes.

### ⚠️ macOS Microphone permission (required, one-time)

Because the agent runs under `launchd`, macOS will silently kill `sox`
the first time it tries to open the microphone unless the sox binary
itself is added to the Microphone privacy list. The symptom is
`Audio stream error: macOS Microphone permission denied for sox` in
the log when a broadcast starts.

Run the bundled helper to get walked through the fix:

```sh
live-translator-agent --grant-mic
```

This opens **System Settings → Privacy & Security → Microphone** and
prints exact steps:

1. Click the `+` button below the list (unlock if prompted)
2. Press `Cmd+Shift+G` in the file picker
3. Paste `/opt/homebrew/bin/sox` → Open
4. Toggle the new **sox** entry ON
5. `brew services restart live-translator-agent`

You only need to do this once per Mac. Granting Mic permission to
Terminal does **not** cascade to launchd-spawned processes.

## Manual install

**Requirements:** Node.js ≥ 18, [sox](https://sox.sourceforge.net/)

```sh
# Install sox
brew install sox

# Clone and install deps
git clone https://github.com/Pzharyuk/live-translator-agent.git
cd live-translator-agent
npm install --production

# Create config
mkdir -p ~/.config/live-translator-agent
cat > ~/.config/live-translator-agent/config.json << 'EOF'
{
  "serverUrl": "https://translate.onit.systems",
  "label": "My Mac",
  "agentPsk": "paste-the-server-PSK-here"
}
EOF

# Run (or use install.sh for launchd setup)
node daemon.js
```

Run `bash install.sh` to install as a launchd service instead. The installer prompts for the server URL, label, and pre-shared key, writes `~/.config/live-translator-agent/config.json` with mode `0600`, and loads the LaunchAgent plist.

## Private IP vs. Cloudflare tunnel

If your Mac is on the same network as the Kubernetes cluster you can point `serverUrl` directly at the in-cluster service IP for lower latency:

```json
{
  "serverUrl": "http://192.168.1.100:3000",
  "label": "My Mac",
  "agentPsk": "paste-the-server-PSK-here"
}
```

| | Private IP | Cloudflare tunnel (`translate.onit.systems`) |
|---|---|---|
| Latency | Lower — no tunnel hop | Higher — traffic routes through Cloudflare edge |
| Resilience | Breaks if the service IP or node changes | Stable — survives pod reschedules and cluster changes |
| Availability | LAN only | Works from anywhere |

Use the private IP when you're always on the same network and want the lowest possible audio round-trip. Use the tunnel URL if the Mac moves between networks or if cluster IP changes are common.

## Staying alive across restarts

When installed via `brew services` or `install.sh`, the daemon runs as a macOS LaunchAgent with `KeepAlive: true`. This means:

- The agent starts automatically when you log in.
- If it crashes or is killed, launchd restarts it within a few seconds.
- It keeps reconnecting to the server on its own — no manual intervention needed after reboots or network drops.

To inspect the service state:
```sh
brew services info live-translator-agent   # Homebrew install
launchctl list | grep live-translator      # raw launchctl
```

## Config options

| Key | Default | Description |
|-----|---------|-------------|
| `serverUrl` | _(required)_ | WebSocket URL of your live-translator backend |
| `label` | `"Mac Daemon"` | Display name shown in the translator UI |
| `device` | _(system default)_ | Audio input device name (see `sox -d --list-devtypes`) |
| `agentPsk` | `""` | Pre-shared key the server requires from agents. Get this from your server admin (`auth.agent_psk` in `application.yaml` / `AGENT_PSK` env). The `AGENT_PSK` env var overrides this field if both are set. |
| `channel` | _(unset)_ | Which input channels of a multi-channel coreaudio device should feed the mono output. Accepts a number (`1`), a sox range string (`"1-8"`), a comma list (`"1,3,5"`), or an array (`[1,3,5]`). Sox `remix` *sums* the selected channels (no 1/N attenuation), so silent channels contribute zero and any active channel passes through at full amplitude. Required for multi-channel interfaces (PreSonus AudioBox, MOTU, RME) where the default downmix would silence a mic. Leave unset for laptops / USB mics. |
| `soxInputRingBytes` | 8192 per input channel, at most `131072` | `--buffer` of Stage A, which sizes the coreaudio ring. Larger absorbs longer stalls before audio is lost, but makes a device with few channels burstier. Values below 1024 are clamped up; `0` omits the flag (sox's own default, 8192). See _Two-stage capture_ below. |
| `soxOutputBufferBytes` | `4096` | `--buffer` of Stage B, which sizes each PCM write to the agent: 4096 bytes is 128 ms. Larger values make delivery burstier. Values below 1024 are clamped up; `0` omits the flag. |
| `soxBufferBytes` | _(unset)_ | Older single-process setting, still honored for Stage A only: it can raise the ring above its default but not lower it, except that `0` still omits the flag. Ignored when `soxInputRingBytes` is set. Safe to remove. |
| `soxInputBufferBytes` | _(unset)_ | Optional `--input-buffer` for Stage B's pipe reads. Rarely useful, and it does **not** affect the coreaudio ring. Values below 16384 are clamped up. If `sox -h` doesn't list the flag, the agent logs a warning and ignores this key. |
| `captureStallTimeoutMs` | `5000` | Restart capture after this many milliseconds without any audio data, for example when a USB interface is unplugged. A quiet room is not a stall. Values below 1000 are clamped up, and values above 2147483647 down; `0` disables the check. Keep it longer than the gap between audio blocks if you raise the buffer sizes a lot. |
| `soxChunkStats` | `false` | When true, log the inter-arrival time of Stage B's output once a minute (`p50` / `p95` / `max`, plus `bytesP50`). Env `SOX_CHUNK_STATS=1` turns it on and `SOX_CHUNK_STATS=0` turns it off; the env var wins over this key. Off by default. |

Numeric settings that are empty, negative or not a number are ignored and the default is used.

### Two-stage capture (macOS, named device)

When a device is selected on macOS, capture runs as two sox processes joined by a FIFO:

```text
Stage A:  sox -q --buffer 131072 -t coreaudio "<device>" -t sox -
Stage B:  sox -q --buffer 4096 -t sox - -r 16000 -c 1 -b 16 -e signed-integer -t raw - [remix <channel>]
```

SoX 14.4.2 uses `--buffer` for both the coreaudio ring and the stdout block, so a single process has to trade one against the other. On an 18-channel 44.1 kHz interface, `8192` overran the ring and `131072` delivered audio in 4-second bursts; `32768` was bursty and still overran. An overrun usually ends sox, because the partial frame it leaves behind reads as end-of-file.

- **Stage A** only captures. It keeps the device's own channels, rate and depth, and has a large ring (about 165 ms on that interface).
- **Stage B** does the `remix`, resampling and conversion, and writes a small block every 128 ms. The `.sox` stream header tells it the input format.

The two are joined by a real FIFO because Node's own child-process pipes are Unix sockets, and SoX 14.4.2 mistakes a socket for a regular file: it takes the few bytes queued at that moment as the length of the recording and exits. The FIFO lives in a private temp directory and is unlinked as soon as both ends are open. The audio between the stages never passes through the agent process.

Which setting applies:

| Stage | `--buffer` value |
|-------|------------------|
| A | `soxInputRingBytes` if set, otherwise the larger of `soxBufferBytes` and the default for the device |
| B | `soxOutputBufferBytes` if set, otherwise `4096` |

A small `soxBufferBytes` left over from an older install is deliberately not applied to the ring: it was set to smooth the output, which Stage B now handles, and would bring the overruns back. To shrink the ring on purpose, use `soxInputRingBytes`.

Stage A also writes to the FIFO in `--buffer`-sized blocks, so its default depends on the number of input channels macOS reports: 8192 bytes per channel, capped at `131072`. That is a block every 41–46 ms and a ring of 165–186 ms at 44.1 kHz, from a mono mic up to an 18-channel interface. If the channel count is unknown, `131072` is used. An interface with many more channels or a much higher sample rate gets a proportionally shorter ring; raise `soxInputRingBytes` if it overruns.

If the log still shows `coreaudio: unhandled buffer overrun`, raise `soxInputRingBytes`. Set `soxChunkStats` to see how steadily audio arrives. `node scripts/bench-sox-buffer.js` compares output buffer sizes on a paced pipe and needs `sox` and `pv`; it does not exercise coreaudio.

The default device, and every non-macOS install, still use a single sox process via `node-record-lpcm16`. The `sox*Bytes` keys don't apply there.

## Automatic capture restart

If sox exits on its own during a broadcast, the agent restarts it after 500 ms, doubling up to 5 s, for at most 8 attempts (about 27 s). A capture that delivers audio for 30 s earns a fresh set of attempts. The server receives `audio_stream_error` only when all attempts fail; earlier failures appear only in the agent log as `Capture failed ... restart N/8`. After that, refreshing the device list or selecting the same device again during the broadcast starts a new round of attempts. Stopping the broadcast, switching device or disconnecting cancels a pending restart.

The two stages succeed or fail together: if either exits, the other is killed straight away and the pair counts as one failure. The log says which stage went first and why, for example `Stage A (coreaudio) exited (code=0 signal=null): coreaudio: unhandled buffer overrun x3`.

Refreshing the device list from the admin UI runs in the background and does not interrupt capture. If it fails, times out or returns unusable output, the previous list is kept.

If a refresh shows that the selected device is gone, capture stops and the server gets an `audio_stream_error`. The agent then captures nothing until a device is selected again; it does not switch to the default device, which could put the wrong microphone on air. Selecting a device during a broadcast starts capture on it straight away. An agent that never had a device selected uses the default device as before.

If macOS doesn't return a device list when the agent starts, the agent keeps retrying in the background (after 1 s, doubling up to once a minute) and registers again once it has one, so the server can restore the saved device. Until then a broadcast uses the default device.

A capture that stops delivering audio without exiting is restarted the same way after `captureStallTimeoutMs`.

## Pre-shared key (agent auth)

The backend rejects `register_audio_source` from any socket that doesn't present the configured pre-shared key, so a random client cannot connect to your server and impersonate an agent.

- **Where it lives on the server:** `auth.agent_psk` in `application.yaml`, populated from the `AGENT_PSK` environment variable.
- **Where it lives on the agent:** `agentPsk` in `~/.config/live-translator-agent/config.json`, or the `AGENT_PSK` environment variable (env wins).
- **How it travels:** in the Socket.IO handshake (`auth.agentPsk`), not as an event payload, and protected by HTTPS/WSS in transit when `serverUrl` uses `https://`.
- **If it's wrong:** the server logs `register_audio_source REJECTED ... invalid or missing PSK`, emits `agent_auth_error` to the agent, and disconnects. The agent logs the rejection and stops trying to register.
- **If the server has no PSK configured (empty string):** the server logs a warning on every registration and accepts the connection. Only use that mode while bootstrapping.

### Where the daemon looks for the key

The lookup order in `daemon.js` is:

1. `AGENT_PSK` environment variable (if set and non-empty)
2. `agentPsk` field in `~/.config/live-translator-agent/config.json`
3. otherwise empty — the daemon logs a warning and tries to register anyway (the server will reject it unless enforcement is off)

To rotate without editing JSON, set the env var inside the LaunchAgent plist (`~/Library/LaunchAgents/com.live-translator.agent.plist`):

```xml
<key>EnvironmentVariables</key>
<dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>HOME</key>
    <string>/Users/you</string>
    <key>AGENT_PSK</key>
    <string>new-psk-here</string>
</dict>
```

Then reload the service:

```sh
launchctl unload ~/Library/LaunchAgents/com.live-translator.agent.plist
launchctl load   ~/Library/LaunchAgents/com.live-translator.agent.plist
# or: brew services restart live-translator-agent
```

### Rotating the PSK

1. Server admin updates `AGENT_PSK` in Vault (or the deployment env) and redeploys the backend.
2. On the Mac, edit `~/.config/live-translator-agent/config.json` (or the plist env var) with the new value.
3. `brew services restart live-translator-agent` — the daemon reconnects with the new key.

If you rotate the server-side key but forget to update agents, you'll see `agent_auth_error: invalid_psk` in the agent log and the daemon will sit idle until the keys match again.

## Multi-channel audio interfaces

USB/Thunderbolt interfaces like the PreSonus AudioBox 1818 VSL, MOTU UltraLite, or RME Babyface expose 8–18 input channels at once. Sox opens the device at its native channel count and then downmixes to mono — averaging *all* channels. If your mic is plugged into channel 1 of an 18-channel device, the signal is divided by 18 and arrives as effective silence (sox shows `In:0.00%` while still producing PCM bytes).

The fix is to set the `channel` config option so sox uses `remix` to select which input channels feed the mono output. **`remix` sums** the selected channels (it does *not* average them), so silent channels contribute 0 and any active channel passes through at full amplitude.

```json
{
  "serverUrl": "https://translate.onit.systems",
  "label": "Console Mac",
  "agentPsk": "...",

  "channel": 1            // just channel 1
  // "channel": "1-8"     // sum channels 1–8 — use this when a mixer
                          //   feeds the AudioBox on any of several channels
  // "channel": "1,3,5"   // sum specific channels
  // "channel": [1,3,5]   // array form
}
```

The startup log line shows the active spec, e.g. `[direct coreaudio, remix 1-8, ring buffer 131072B, output buffer 4096B]`.

To find which channel your mic is on, run sox manually and check per-channel RMS:

```sh
sox -t coreaudio "AudioBox 1818 VSL" -n stats trim 0 5
```

The channel(s) with a real RMS (not `-inf dB`) are the ones to include in `channel`. If you can't predict which channel will be active (e.g. a mixer routes audio dynamically), use a range that covers all the inputs the mixer might use — sox will sum them and unused channels stay at zero.

> **Note:** if *every* channel reports `-inf dB` / `Pk count` equal to all-zero samples, the issue is upstream of channel selection — sox is being handed empty buffers. Check macOS Microphone permission for Terminal *and* sox in System Settings → Privacy & Security → Microphone, and confirm the device driver is loaded (PreSonus interfaces require Universal Control; MOTU/RME ship their own drivers).

## Troubleshooting

| Symptom | Likely cause |
|---------|--------------|
| `Server rejected registration: ...invalid PSK` in agent log | `agentPsk` (or `AGENT_PSK` env) does not match the server's `auth.agent_psk`. Fix and restart the daemon. |
| `No agentPsk in config and AGENT_PSK env unset` warning at startup | Config has no key and env is empty. Works only if the server's PSK is also empty (enforcement off). |
| Agent connects but never streams; server logs show no registration | Connection succeeded but `register_audio_source` was rejected. Look for `register_audio_source REJECTED` in the server log. |
| `macOS Microphone permission denied for sox` on broadcast start | Add `/opt/homebrew/bin/sox` to System Settings → Privacy & Security → Microphone (see `--grant-mic` helper above). The `[direct coreaudio]` capture path usually bypasses this; the `node-record-lpcm16` path (default device on macOS) still needs the grant. |
| `no audio for ...ms, device stalled or disconnected` in agent log | The device stopped delivering data, usually because it was unplugged or lost power. The agent retries; check the cable and power. |
| `Selected device "..." is no longer available` | A device refresh no longer found it. Reconnect it and refresh the device list, or select another device. |
| `coreaudio: unhandled buffer overrun` in agent log | The coreaudio ring filled up before sox could empty it. Raise `soxInputRingBytes` (see _Two-stage capture_ above). |
| Server shows the agent registered + streaming, but viewers hear silence on a multi-channel interface | Set `channel: N` in `config.json` to pick the actual mic channel (see _Multi-channel audio interfaces_ above). |

## Dependencies

- [`socket.io-client`](https://github.com/socketio/socket.io-client) — WebSocket transport
- [`node-record-lpcm16`](https://github.com/gillesdemey/node-record-lpcm16) — mic capture via `sox`
