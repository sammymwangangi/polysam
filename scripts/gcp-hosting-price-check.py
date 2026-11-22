"""Read current public hosting prices using existing gcloud authentication."""
import json
import subprocess
import sys
import datetime as dt
import urllib.parse
import urllib.request


def main():
    auth = subprocess.run(
        ["gcloud.cmd", "auth", "print-access-token", "--quiet"],
        capture_output=True, text=True, check=True, timeout=25,
    )
    token = auth.stdout.strip()
    results = {}
    skus = {} if "--traffic-only" in sys.argv else {
        "e2_core_zurich": "CCEF-2733-ADEB",
        "e2_ram_zurich": "9C82-E173-62D8",
        "balanced_disk_zurich": "CAF4-ADE9-58BA",
    }
    for label, sku in skus.items():
        request = urllib.request.Request(
            f"https://cloudbilling.googleapis.com/v2beta/skus/{sku}/price",
            headers={"Authorization": f"Bearer {token}"},
        )
        with urllib.request.urlopen(request, timeout=15) as response:
            price = json.load(response)
        default = next(p for p in price["skuPrices"]
                       if p["consumptionModelDescription"] == "Default")
        rate = default["rate"]
        value = rate["tiers"][0]["listPrice"]
        results[label] = {
            "sku": sku,
            "usd": int(value.get("units", 0)) + value.get("nanos", 0) / 1e9,
            "unit": rate["unitInfo"],
        }
    query = urllib.parse.urlencode({
        "filter": 'metric.type="compute.googleapis.com/instance/network/sent_bytes_count" AND resource.type="gce_instance"',
        "interval.startTime": "2026-11-01T00:00:00Z",
        "interval.endTime": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "aggregation.alignmentPeriod": "86400s",
        "aggregation.perSeriesAligner": "ALIGN_SUM",
        "aggregation.crossSeriesReducer": "REDUCE_SUM",
    })
    request = urllib.request.Request(
        "https://monitoring.googleapis.com/v3/projects/project-45ad6e84-7718-4188-9a3/timeSeries?" + query,
        headers={"Authorization": f"Bearer {token}"},
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            traffic = json.load(response)
        points = [p for series in traffic.get("timeSeries", [])
                  for p in series.get("points", [])]
        sent = sum(float(p["value"].get("int64Value", p["value"].get("doubleValue", 0)))
                   for p in points)
        results["november_sent_network"] = {
            "gib": sent / 1024**3, "points": len(points),
            "hasMore": bool(traffic.get("nextPageToken")),
            "daily": [{"end": p["interval"]["endTime"],
                       "gib": float(p["value"].get("int64Value", p["value"].get("doubleValue", 0))) / 1024**3}
                      for p in points],
            "note": "All monitored VM network traffic sent, not destination-classified billable internet egress.",
        }
    except Exception as exc:
        results["november_sent_network"] = {"error": str(exc)}
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
