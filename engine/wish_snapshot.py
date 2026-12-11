"""Fetch and decide publication of the public wish-count snapshot.

Only the public GET /count.json endpoint and the already-published static
wish-snapshot.json are read here. No D1 credentials or write API are used.
Local builds stay offline unless a caller explicitly invokes this module.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import pathlib
import sys
import urllib.error
import urllib.parse
import urllib.request

VERSION = 1
MAX_COUNT = 2**53 - 1
USER_AGENT = "EstroWatch-Pages-Snapshot/1"


class SnapshotError(ValueError):
    pass


class NotFound(SnapshotError):
    pass


def _utc(value: str) -> dt.datetime:
    try:
        parsed = dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except Exception as exc:
        raise SnapshotError("invalid timestamp") from exc
    if parsed.tzinfo is None:
        raise SnapshotError("timestamp must include a timezone")
    return parsed.astimezone(dt.timezone.utc)


def _now(value: str | None) -> dt.datetime:
    return _utc(value) if value else dt.datetime.now(dt.timezone.utc)


def _check_count(value) -> int:
    # bool is an int subclass but is never a valid count.
    if isinstance(value, bool) or not isinstance(value, int):
        raise SnapshotError("count must be an integer")
    if value < 0 or value > MAX_COUNT:
        raise SnapshotError("count outside safe range")
    return value


def validate_published(payload, *, now: str | None = None) -> dict:
    version = payload.get("version") if isinstance(payload, dict) else None
    if isinstance(version, bool) or not isinstance(version, int) or version != VERSION:
        raise SnapshotError("unsupported snapshot version")
    count = _check_count(payload.get("count"))
    observed = payload.get("observedAt")
    when = _utc(observed)
    # Allow small clock skew, but reject accidentally generated future dates.
    if when > _now(now) + dt.timedelta(minutes=5):
        raise SnapshotError("observedAt is in the future")
    result = {"version": VERSION, "count": count,
              "observedAt": when.replace(microsecond=0).isoformat().replace("+00:00", "Z")}
    source_sha = payload.get("sourceSha")
    if source_sha is not None:
        if not isinstance(source_sha, str) or not source_sha:
            raise SnapshotError("sourceSha must be a non-empty string")
        result["sourceSha"] = source_sha
    return result


def normalize_worker(payload, *, now: str | None = None) -> dict:
    if not isinstance(payload, dict):
        raise SnapshotError("worker response must be an object")
    count = _check_count(payload.get("count"))
    observed = _now(now)
    return {"version": VERSION, "count": count,
            "observedAt": observed.replace(microsecond=0).isoformat().replace("+00:00", "Z")}


def read_snapshot(path: str | pathlib.Path, *, now: str | None = None) -> dict:
    p = pathlib.Path(path)
    try:
        payload = json.loads(p.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise
    except (OSError, json.JSONDecodeError) as exc:
        raise SnapshotError(f"cannot read snapshot: {exc}") from exc
    return validate_published(payload, now=now)


def write_snapshot(path: str | pathlib.Path, snapshot: dict, *, source_sha: str | None = None) -> None:
    p = pathlib.Path(path)
    snapshot = dict(snapshot)
    if source_sha:
        snapshot["sourceSha"] = source_sha
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")) + "\n",
                   encoding="utf-8")
    tmp.replace(p)


def fetch_json(url: str, *, expected_host: str | None = None, timeout: float = 8.0,
               opener=None) -> dict:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise SnapshotError("snapshot URL must be HTTPS without credentials")
    if expected_host and parsed.hostname != expected_host:
        raise SnapshotError("unexpected snapshot host")
    # Do not inherit redirects: a redirect can move this public GET to an
    # arbitrary origin and bypass the configured host check.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    opener = opener or urllib.request.build_opener(NoRedirect)
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    try:
        with opener.open(req, timeout=timeout) as response:
            if response.status != 200:
                raise SnapshotError(f"snapshot HTTP {response.status}")
            if response.headers.get_content_type() != "application/json":
                raise SnapshotError("snapshot response is not JSON")
            body = response.read(65537)
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            raise NotFound("snapshot not found (404)") from exc
        raise SnapshotError(f"snapshot HTTP {exc.code}") from exc
    except (urllib.error.URLError, OSError) as exc:
        raise SnapshotError(f"snapshot request failed: {exc}") from exc
    if len(body) > 65536:
        raise SnapshotError("snapshot response too large")
    try:
        return json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise SnapshotError("invalid snapshot JSON") from exc


def make_plan(*, event: str, old: dict | None, new: dict | None,
              old_error: Exception | None = None, new_error: Exception | None = None,
              now: str | None = None, current_sha: str | None = None,
              published_sha: str | None = None) -> dict:
    """Return an explicit release decision and the snapshot to publish.

    ``old=None`` with ``old_error=NotFound`` is the legitimate first-deploy
    state. Any other failure to verify an existing old snapshot blocks a
    release that would otherwise overwrite it with a null seed.
    """
    first = old is None and isinstance(old_error, NotFound)
    if old is None and not first:
        raise SnapshotError("cannot verify whether a previously published snapshot exists") from old_error
    if old is not None:
        old = validate_published(old, now=now)
    if new is not None:
        new = validate_published(new, now=now)

    regression = old is not None and new is not None and new["count"] < old["count"]
    if regression:
        # Monotonic operational invariant. Preserve the known-good seed; an
        # explicit future administrative reset needs its own versioning.
        snapshot, reason = old, "count-regression"
    elif new is not None:
        snapshot = new
        reason = "count-increase" if old is not None else "first-snapshot"
    elif old is not None:
        snapshot, reason = old, "preserve-old-after-read-failure"
    else:
        snapshot, reason = None, "snapshot-unavailable"

    if event != "schedule":
        # Code/content/CI/Watch/manual releases always proceed once an old
        # snapshot is known to be valid or explicitly absent (404). A failed
        # Worker read preserves the old value; first deploy may remain null.
        if old is None and new is None:
            reason = "first-without-snapshot"
        return {"release": True, "snapshot": snapshot,
                "reason": "count-regression" if regression else
                          "first-without-snapshot" if old is None and new is None else "normal-release"}

    if old is None:
        # Do not let an unknown published revision trigger an empty first
        # snapshot release merely because site code is behind/unknown.
        if new is not None:
            return {"release": True, "snapshot": new, "reason": "first-snapshot"}
        return {"release": False, "snapshot": None, "reason": "snapshot-unavailable"}

    if published_sha is None:
        published_sha = old.get("sourceSha")
    code_behind = bool(current_sha and published_sha and current_sha != published_sha)
    code_unknown = bool(current_sha and not published_sha)
    if code_behind or code_unknown:
        # A scheduled run may be the only pending publisher after a code push
        # replaced a pending workflow run. Publish current code even when the
        # count did not change; a failed refresh still carries the old seed.
        return {"release": True, "snapshot": snapshot,
                "reason": "code-behind" if code_behind else "published-revision-unknown"}
    if regression:
        return {"release": False, "snapshot": old, "reason": reason}
    if new is None:
        return {"release": False, "snapshot": old, "reason": reason}
    if new["count"] == old["count"]:
        return {"release": False, "snapshot": old, "reason": "unchanged"}
    return {"release": True, "snapshot": snapshot, "reason": reason}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--snapshot-url", required=True)
    parser.add_argument("--snapshot-host")
    parser.add_argument("--published-url")
    parser.add_argument("--published-host")
    parser.add_argument("--snapshot-file", required=True)
    parser.add_argument("--decision-file", required=True)
    parser.add_argument("--event", default="workflow_dispatch")
    parser.add_argument("--current-sha")
    parser.add_argument("--published-sha")
    parser.add_argument("--now")
    parser.add_argument("--source-sha")
    args = parser.parse_args(argv)

    old = None
    old_error = None
    if args.published_url:
        try:
            old = validate_published(fetch_json(args.published_url, expected_host=args.published_host), now=args.now)
        except Exception as exc:
            old_error = exc
    else:
        old_error = NotFound("published URL not configured")

    new = None
    new_error = None
    try:
        new = normalize_worker(fetch_json(args.snapshot_url, expected_host=args.snapshot_host), now=args.now)
    except Exception as exc:
        new_error = exc

    try:
        plan = make_plan(event=args.event, old=old, new=new, old_error=old_error,
                         new_error=new_error, now=args.now, current_sha=args.current_sha,
                         published_sha=args.published_sha)
    except SnapshotError as exc:
        plan = {"release": False, "snapshot": None, "reason": "old-snapshot-unverified",
                "error": str(exc)}

    pathlib.Path(args.decision_file).write_text(
        json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if plan.get("snapshot"):
        write_snapshot(args.snapshot_file, plan["snapshot"], source_sha=args.source_sha)
    print(json.dumps({k: v for k, v in plan.items() if k != "snapshot"}, ensure_ascii=False))
    return 0 if plan.get("release") or plan.get("reason") in {
        "unchanged", "count-regression", "snapshot-unavailable",
        "preserve-old-after-read-failure"} else 1


if __name__ == "__main__":
    sys.exit(main())
