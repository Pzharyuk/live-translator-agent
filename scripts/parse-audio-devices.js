'use strict';

/**
 * Parse the JSON output of `system_profiler SPAudioDataType -json`
 * into a flat list of input devices.
 * Shape: [{ id: string, name: string, channels: number }]
 *
 * Throws when the output is truncated, empty or not a device report. An empty
 * result therefore means "no input devices", never "couldn't tell".
 */
function parseAudioDevices(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  // Usually one "coreaudio_device" group holding every device.
  const groups = (Array.isArray(data?.SPAudioDataType) ? data.SPAudioDataType : [])
    .filter((entry) => Array.isArray(entry?._items));
  if (groups.length === 0) throw new Error('system_profiler returned no audio device report');

  const items = groups.flatMap((entry) => entry._items);
  const devices = [];
  for (const item of items) {
    if (typeof item?.coreaudio_device_input !== 'number' || item.coreaudio_device_input <= 0) continue;
    const id = String(item.coreaudio_device_id ?? item._name);
    const name = String(item._name ?? id);
    if (!id || !name) continue;
    devices.push({ id, name, channels: item.coreaudio_device_input });
  }
  return devices;
}

module.exports = { parseAudioDevices };
