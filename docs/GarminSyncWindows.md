# Deploy a Withings-to-Garmin Connect sync

This Windows example imports Withings weigh-ins from a YourOwnWeigh Cloudflare Worker into Garmin Connect. It runs beside the Worker as a scheduled Python client. Garmin uploads use the community Python client for Garmin Connect's private API. [YourOwnWeigh Readings API](https://github.com/TomAnthony/YourOwnWeigh/tree/main/contracts/readings/v1) · [garminconnect](https://github.com/cyberjunky/python-garminconnect)

## Prerequisites

- A YourOwnWeigh Worker over HTTPS with readings for the selected user. [Cloudflare quick start](https://github.com/TomAnthony/YourOwnWeigh#quick-start-using-cloudflare)
- The user's numeric ID or unique three-letter name from YourOwnWeigh and the Sync API password from Settings. HTTP Basic authentication uses the username `reader`. The Sync API password grants access to the household's readings, so prefer a dedicated Sync API password over the dashboard admin password.
- A Garmin Connect account and a Windows machine with Python 3.13. Use a private directory and the same Windows account for credential setup and scheduled runs.

Check Worker access from the Windows machine. Replace the host, user reference, and start date. Enter the Sync API password at the prompt. The command displays the HTTP status without printing the readings.

```powershell
curl.exe --user reader --silent --show-error --output NUL --write-out 'HTTP %{http_code}\n' 'https://your-worker.your-subdomain.workers.dev/api/users/ABC/readings?since=2025-01-01&limit=1'
```

## Install

Run these commands in PowerShell under the account that will run the sync. The `pywin32` package provides access to Windows DPAPI for local credential storage.

```powershell
$syncDir = Join-Path $env:LOCALAPPDATA 'YourOwnWeigh\GarminSync'
New-Item -ItemType Directory -Path $syncDir -Force
Set-Location -LiteralPath $syncDir
py -3.13 -m venv .venv
& '.\.venv\Scripts\python.exe' -m pip install 'garminconnect==0.3.21' 'pywin32==312'
```

Save this as `sync-config.json` in that directory. Set `since` to the first UTC date to import, inclusive. Set `garmin_timezone` to the IANA time zone Garmin uses for your weight history so the sync can check the correct day before uploading. Use one directory per Worker user and Garmin account pair.

```json
{
  "worker_url": "https://your-worker.your-subdomain.workers.dev",
  "user": "ABC",
  "since": "2025-01-01",
  "garmin_timezone": "Etc/UTC"
}
```

Save the following as `sync-withings-garmin.py` in the same directory.

```python
import argparse
from contextlib import closing
from datetime import UTC, date, datetime
from getpass import GetPassWarning, getpass
import json
import logging
import math
import os
from pathlib import Path
import re
import sqlite3
import time
from urllib.parse import urlsplit
import warnings
from zoneinfo import ZoneInfo

from garminconnect import Garmin
import requests
import win32crypt


ROOT = Path(__file__).resolve().parent
CREDENTIALS = ROOT / "credentials.dpapi"
STATE = ROOT / "sync.sqlite3"
LOG = logging.getLogger("garmin-sync")
RETRY_DELAY = 3600
CRYPTPROTECT_UI_FORBIDDEN = 1


class SyncError(Exception):
    """A diagnostic suitable for the sync log."""


def read_config():
    config = json.loads((ROOT / "sync-config.json").read_text(encoding="utf-8-sig"))
    host = urlsplit(config["worker_url"])
    user = str(config["user"])
    if (host.scheme != "https" or not host.hostname or host.username is not None
            or host.path not in ("", "/") or host.query or host.fragment):
        raise SyncError("Use the HTTPS Worker origin in worker_url.")
    if not re.fullmatch(r"[A-Za-z]{3}|[0-9]+", user):
        raise SyncError("Use a numeric user ID or a unique three-letter name.")
    url = f"https://{host.netloc}/api/users/{user}/readings"
    start = date.fromisoformat(config["since"]).isoformat()
    return url, start, ZoneInfo(config["garmin_timezone"])


def load_credentials():
    if not CREDENTIALS.is_file():
        raise SyncError("Run setup under the Windows account that will run the sync.")
    _, cleartext = win32crypt.CryptUnprotectData(
        CREDENTIALS.read_bytes(), None, None, None, CRYPTPROTECT_UI_FORBIDDEN
    )
    return json.loads(cleartext)


def save_credentials(bundle):
    protected = win32crypt.CryptProtectData(
        json.dumps(bundle).encode("utf-8"), "YourOwnWeigh Garmin sync",
        None, None, None, CRYPTPROTECT_UI_FORBIDDEN,
    )
    staged = CREDENTIALS.with_suffix(".tmp")
    staged.write_bytes(protected)
    staged.replace(CREDENTIALS)


def setup(url):
    previous = load_credentials() if CREDENTIALS.is_file() else None
    if previous is None and STATE.exists():
        raise SyncError("Use a new directory to link accounts without their original credentials.")
    warnings.simplefilter("error", GetPassWarning)
    reader_password = getpass("YourOwnWeigh Sync API password: ")
    email = input("Garmin Connect email: ").strip()
    password = getpass("Garmin Connect password: ")
    if not reader_password or not email or not password:
        raise SyncError("Enter both sets of credentials.")
    os.environ.pop("GARMINTOKENS", None)
    garmin = Garmin(email, password, prompt_mfa=lambda: getpass("Garmin MFA code: "))
    garmin.login()
    profile = garmin.display_name
    if not profile or (previous and (previous["url"], previous["profile"]) != (url, profile)):
        raise SyncError("Use a separate directory for a different Worker user or Garmin account.")
    save_credentials({
        "url": url, "profile": profile, "reader_password": reader_password,
        "garmin_session": garmin.client.dumps(),
    })
    LOG.info("Credentials saved for this Windows account.")


def number(value):
    if isinstance(value, bool):
        return None
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return result if math.isfinite(result) else None


def body_composition(row):
    metrics = row.get("metrics") or {}
    weight = number(metrics.get("weight_kg", row.get("weight_kg")))
    if weight is None or not 0 < round(weight, 2) < 655.35:
        return None
    fields = {"weight": round(weight, 2)}
    fat = number(metrics.get("fat_ratio_pct"))
    if fat is not None and 0 <= fat <= 100:
        fields["percent_fat"] = round(fat, 2)
    else:
        fat_mass = number(metrics.get("fat_mass_kg"))
        if fat_mass is not None and 0 <= fat_mass <= weight:
            fields["percent_fat"] = round(100 * fat_mass / weight, 2)
    water = number(metrics.get("water_mass_kg"))
    if water is not None and 0 <= water <= weight:
        fields["percent_hydration"] = round(100 * water / weight, 2)
    bone = number(metrics.get("bone_mass_kg"))
    if bone is not None and 0 < bone <= weight:
        fields["bone_mass"] = round(bone, 2)
    return fields


def fetch_readings(url, start, password):
    params = {"since": start, "limit": 1000}
    cursors = set()
    readings = {}
    with requests.Session() as session:
        while True:
            response = session.get(
                url, params=params, auth=("reader", password),
                timeout=(5, 20), allow_redirects=False,
            )
            if response.status_code != 200:
                raise SyncError(f"YourOwnWeigh returned HTTP {response.status_code}.")
            page = response.json()
            for row in page["readings"]:
                if row.get("time_quality") not in (None, "trusted") or not row.get("timestamp"):
                    continue
                timestamp = datetime.fromisoformat(row["timestamp"])
                composition = body_composition(row)
                if timestamp.tzinfo is not None and composition is not None:
                    readings.setdefault(int(row["id"]), (timestamp.astimezone(UTC), composition))
            cursor = page["next_cursor"]
            if cursor is None:
                break
            if not isinstance(cursor, str) or not cursor or cursor in cursors:
                raise SyncError("The Worker returned an invalid or repeated cursor.")
            cursors.add(cursor)
            params["cursor"] = cursor
    return sorted(readings.items(), key=lambda item: (item[1][0], item[0]))


def garmin_timestamp(value):
    if isinstance(value, (int, float)):
        return int(value / 1000 if abs(value) >= 100_000_000_000 else value)
    stamp = datetime.fromisoformat(value)
    return int(stamp.replace(tzinfo=stamp.tzinfo or UTC).timestamp())


def garmin_has_reading(garmin, timestamp, weight, zone):
    day = timestamp.astimezone(zone).date().isoformat()
    result = garmin.get_daily_weigh_ins(day)
    if not result:
        return False
    for entry in result["dateWeightList"]:
        if garmin_timestamp(entry["timestampGMT"]) != int(timestamp.timestamp()):
            continue
        saved_weight = number(entry["weight"])
        if saved_weight is not None and saved_weight >= 1000:
            saved_weight /= 1000
        if saved_weight is not None and abs(saved_weight - weight) < 0.015:
            return True
        raise SyncError("Garmin already has a different weight at this timestamp.")
    return False


def sync(readings, bundle, zone, limit):
    with closing(sqlite3.connect(STATE)) as db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS imports "
            "(id INTEGER PRIMARY KEY, attempted REAL, verified INTEGER NOT NULL)"
        )
        verified = {row[0] for row in db.execute("SELECT id FROM imports WHERE verified = 1")}
        pending = [reading for reading in readings if reading[0] not in verified][:limit]
        if not pending:
            LOG.info("No new weigh-ins to sync.")
            return

        garmin = Garmin()
        garmin.login(bundle["garmin_session"])
        if garmin.display_name != bundle["profile"]:
            raise SyncError("The Garmin session belongs to a different account.")
        try:
            for reading_id, (timestamp, fields) in pending:
                if not garmin_has_reading(garmin, timestamp, fields["weight"], zone):
                    row = db.execute("SELECT attempted FROM imports WHERE id = ?", (reading_id,)).fetchone()
                    now = time.time()
                    if row is not None and now - row[0] < RETRY_DELAY:
                        LOG.info("Waiting for Garmin to confirm reading %d.", reading_id)
                        continue
                    with db:
                        db.execute("INSERT OR REPLACE INTO imports VALUES (?, ?, 0)", (reading_id, now))
                    garmin.add_body_composition(timestamp.isoformat(), **fields)
                    if not garmin_has_reading(garmin, timestamp, fields["weight"], zone):
                        raise SyncError("Garmin has yet to confirm the upload. Check its weight history.")
                with db:
                    db.execute("INSERT OR REPLACE INTO imports VALUES (?, NULL, 1)", (reading_id,))
                LOG.info("Verified reading %d in Garmin.", reading_id)
        finally:
            session = garmin.client.dumps()
            if session != bundle["garmin_session"]:
                save_credentials({**bundle, "garmin_session": session})


def main():
    parser = argparse.ArgumentParser(description="Sync YourOwnWeigh readings to Garmin Connect.")
    parser.add_argument("mode", choices=("setup", "preview", "sync"))
    parser.add_argument("--limit", type=int, default=10, help="Maximum pending weigh-ins in this run.")
    parser.add_argument("--log", action="store_true", help="Also write to sync.log in the sync directory.")
    args = parser.parse_args()
    if args.limit < 1:
        parser.error("--limit must be greater than zero.")
    logging.getLogger().addHandler(logging.NullHandler())
    logging.getLogger("garminconnect").setLevel(logging.CRITICAL + 1)
    formatter = logging.Formatter("%(asctime)s %(levelname)s %(message)s", "%d/%m/%y %H:%M:%S")
    LOG.setLevel(logging.INFO)
    LOG.propagate = False
    handlers = [logging.StreamHandler()]
    if args.log:
        handlers.append(logging.FileHandler(ROOT / "sync.log", encoding="utf-8"))
    for handler in handlers:
        handler.setFormatter(formatter)
        LOG.addHandler(handler)

    try:
        url, start, zone = read_config()
        if args.mode == "setup":
            setup(url)
            return 0
        bundle = load_credentials()
        if bundle["url"] != url:
            raise SyncError("Use a separate directory and setup for a different Worker user.")
        readings = fetch_readings(url, start, bundle["reader_password"])
        LOG.info("Eligible weigh-ins since %s: %d.", start, len(readings))
        if args.mode == "sync":
            sync(readings, bundle, zone, args.limit)
    except SyncError as error:
        LOG.error("%s", error)
        return 1
    except Exception as error:
        LOG.error("Sync failed (%s).", type(error).__name__)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
```

## Sign in, preview, and test one weigh-in

Run setup interactively. Enter the Withings source credential from YourOwnWeigh, then your Garmin Connect credentials and MFA code if requested. The saved file contains the Sync API password and the reusable Garmin session, encrypted with Windows DPAPI for the current user. Keep the directory private and retain the account that created it for unattended runs.

```powershell
& '.\.venv\Scripts\python.exe' '.\sync-withings-garmin.py' setup
```

Preview fetches all pages and reports how many weigh-ins qualify. It makes no Garmin requests.

```powershell
& '.\.venv\Scripts\python.exe' '.\sync-withings-garmin.py' preview
```

Import at most the first pending weigh-in, oldest first. Check Garmin Connect under **Health Stats → Weight** for its original date, time, weight, and available body composition. If a matching weigh-in already exists, the sync records it as verified.

```powershell
& '.\.venv\Scripts\python.exe' '.\sync-withings-garmin.py' sync --limit 1 --log
```

The sync uses kilograms for weight and bone mass. It takes body fat from `fat_ratio_pct` when the scale supplies it, otherwise it calculates `100 × fat_mass_kg / weight_kg`. It calculates body water as `100 × water_mass_kg / weight_kg`. Heart-rate-only groups and groups with unreliable timestamps are skipped. Fat-free mass, total muscle mass, visceral fat index, basal metabolic rate, and metabolic age are outside this example's mapping. Optional fields are sent only when the source supplies usable values.

## Schedule and monitor

Create a Windows Task Scheduler task under the Windows account used for setup.

- Set a trigger to repeat every hour. Set **If the task is already running** to **Do not start a new instance** and keep manual runs separate from scheduled runs.
- Set **Program/script** to the absolute path to `.venv\Scripts\python.exe`. Set **Add arguments** to the quoted absolute path to `sync-withings-garmin.py` followed by `sync --log`. Set **Start in** to the sync directory.
- For unattended operation, select **Run whether user is logged on or not** with a credential-backed logon. Test a run while signed out to verify access to the encrypted credentials.
- Check **Last Run Result** and `sync.log`. Keep `sync.sqlite3` between runs. The default limit is ten pending weigh-ins per run, so a large backlog progresses in batches. A connection failure after upload can leave the result uncertain. The sync checks Garmin before retrying and allows an hour for a pending upload to become visible.

If setup succeeds but the scheduled run fails to decrypt the credentials, check which Windows account and logon type the task uses. If Garmin requires a new sign-in, pause the task and rerun `setup` for the same account. If the Worker returns HTTP 401, check the Sync API password in YourOwnWeigh. For HTTP 404, check that the selected user exists and is unambiguous.

The sync reads `/readings` and keeps its own import history. YourOwnWeigh's Apple Health acknowledgments are independent.
