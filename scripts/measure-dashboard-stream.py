"""Measure local dashboard wire payloads; emits only transport/health summaries."""
import argparse
import datetime as dt
import json
import time
import urllib.request
import zlib


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--seconds', type=float, default=20)
    parser.add_argument('--identity', action='store_true')
    parser.add_argument('--patches', action='store_true')
    args = parser.parse_args()
    request = urllib.request.Request('http://127.0.0.1:8484/api/events' + ('?patches=1' if args.patches else ''),
                                     headers={'Accept-Encoding': 'identity' if args.identity else 'gzip'})
    wire = decoded = frames = 0
    pending = b''
    last = None
    sequence = None
    with urllib.request.urlopen(request, timeout=5) as response:
        encoding = response.headers.get('Content-Encoding', 'identity')
        inflater = zlib.decompressobj(16 + zlib.MAX_WBITS) if encoding == 'gzip' else None
        start = time.monotonic()
        while time.monotonic() - start < args.seconds:
            chunk = response.read1(65536)
            if not chunk:
                break
            wire += len(chunk)
            chunk = inflater.decompress(chunk) if inflater else chunk
            decoded += len(chunk)
            pending += chunk
            while b'\n\n' in pending:
                frame, pending = pending.split(b'\n\n', 1)
                if frame.startswith(b'data: '):
                    packet = json.loads(frame[6:])
                    if args.patches:
                        if packet['kind'] == 'snapshot':
                            assert packet['sequence'] == 1
                            last = packet['snapshot']
                        else:
                            assert last is not None and packet['sequence'] == sequence + 1
                            last.update(packet['changes'])
                            for key in packet['removed']:
                                last.pop(key, None)
                        sequence = packet['sequence']
                    else:
                        last = packet
                    frames += 1
        duration = time.monotonic() - start
    out = {'measuredAtUtc': dt.datetime.now(dt.timezone.utc).isoformat(), 'encoding': encoding, 'patches': args.patches,
           'durationSeconds': duration, 'wirePayloadBytes': wire, 'decodedBytes': decoded,
           'snapshots': frames, 'wireBytesPerSecond': wire / duration,
           'projectedGiBPerDayPerConnection': wire / duration * 86400 / 1024**3,
           'note': 'Short loopback sample, not an invoice or a guarantee of long-term bandwidth.'}
    if last:
        out['lastHealth'] = {k: last.get(k) for k in ['now', 'running', 'paused', 'paperPaused', 'feedHealth']}
        out['liveArmed'] = last.get('livePilot', {}).get('armed')
    print(json.dumps(out), flush=True)


if __name__ == '__main__':
    main()
