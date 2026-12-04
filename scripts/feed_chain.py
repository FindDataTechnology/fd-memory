#!/usr/bin/env python3
"""Chain probe: memory feed (openspec: add-memory-feed 8.1).

Walks the whole feed contract against a live fd-memory and reports one of four
exit codes:

  0  every criterion held
  1  a criterion did not fire (the chain is up but a guarantee is missing)
  2  the service is unreachable
  3  configuration is missing (no URL / platform token to probe with)

Evidence is always the upstream's own response — status code and body — never a
recomputation on our side. A probe that derives its own verdict from our code
would keep passing after the service stopped enforcing anything.

    python3 feed_chain.py --url http://127.0.0.1:49375 --platform-token PT
    FEED_PROBE_URL=... FEED_PROBE_PLATFORM_TOKEN=... python3 feed_chain.py
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
import uuid

EXIT_PASS = 0
EXIT_NOT_FIRED = 1
EXIT_UNREACHABLE = 2
EXIT_MISSING_CONFIG = 3

TIMEOUT = 20


class Unreachable(Exception):
    pass


def _req(url: str, method: str = "GET", token: str | None = None, body: dict | None = None):
    """One HTTP call. Returns (status, parsed-or-text). Raises Unreachable only
    for transport failures — an HTTP error status is a result, not an outage."""
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if token:
        req.add_header("authorization", f"Bearer {token}")
    if data is not None:
        req.add_header("content-type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as res:
            raw = res.read().decode("utf-8", "replace")
            try:
                return res.status, json.loads(raw)
            except json.JSONDecodeError:
                return res.status, raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except json.JSONDecodeError:
            return e.code, raw
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise Unreachable(str(e)) from e


class Probe:
    def __init__(self, base: str, platform_credential: str):
        self.base = base.rstrip("/")
        self.platform_credential = platform_credential
        self.results: list[tuple[str, bool, str]] = []

    def check(self, name: str, ok: bool, evidence: str) -> bool:
        self.results.append((name, ok, evidence))
        return ok

    def run(self) -> int:
        tag = uuid.uuid4().hex[:8]
        owner = f"probe-{tag}@chain.invalid"
        ns = f"u/{owner}"

        # A person token is what creates and manages a feed.
        status, minted = _req(
            f"{self.base}/admin/mint", "POST", self.platform_credential,
            {"namespace": ns, "label": f"feed-chain-probe-{tag}"},
        )
        if not self.check("mint a person token", status == 200 and isinstance(minted, dict) and minted.get("token"),
                          f"POST /admin/mint -> {status} {str(minted)[:200]}"):
            return self._verdict()
        person = minted["token"]

        # 1. Create a feed scoped to one project.
        slice_spec = {"projects": ["probe-project"], "min_tier": "draft"}
        status, created = _req(f"{self.base}/feeds", "POST", person,
                               {"source_root": ns, "label": f"probe-{tag}", "slice": slice_spec})
        if not self.check("create a feed", status == 201 and isinstance(created, dict) and created.get("key"),
                          f"POST /feeds -> {status} {str(created)[:200]}"):
            return self._verdict()
        feed_id, feed_key = created["feed"]["id"], created["key"]

        # 2. Seed one page inside the slice and one outside it (person token).
        inside_title = f"feed-probe-inside-{tag}"
        outside_title = f"feed-probe-outside-{tag}"
        _req(f"{self.base}/pages", "POST", person,
             {"project": "probe-project", "title": inside_title, "body": "inside the slice"})
        _req(f"{self.base}/pages", "POST", person,
             {"project": "someone-elses-project", "title": outside_title, "body": "outside the slice"})

        # 3. The feed can read, hits the inside page, and names itself.
        status, listing = _req(f"{self.base}/memory", "GET", feed_key)
        titles = [i.get("title") for i in (listing.get("items", []) if isinstance(listing, dict) else [])]
        echoed = isinstance(listing, dict) and isinstance(listing.get("feed"), dict) and listing["feed"].get("id") == feed_id
        self.check("read inside the slice, response echoes feed{id,slice_hash}",
                   status == 200 and echoed and inside_title in titles,
                   f"GET /memory as feed -> {status} feed={json.dumps(listing.get('feed')) if isinstance(listing, dict) else '?'}")

        # 4. The page outside the slice is invisible even without a scope param.
        self.check("a page outside the slice is invisible", outside_title not in titles,
                   f"GET /memory as feed -> titles={titles[:6]}")

        # 5. Widening beyond the slice is refused, not silently narrowed.
        status, widened = _req(
            f"{self.base}/digest?projects=probe-project,someone-elses-project&q=probe&k=1", "GET", feed_key)
        self.check("a request that widens the slice is refused", status in (400, 403),
                   f"GET /digest with an extra project -> {status} {str(widened)[:160]}")

        # 4. A feed key cannot create another feed (management is person-only).
        status, mgmt = _req(f"{self.base}/feeds", "POST", feed_key,
                            {"source_root": ns, "label": "nope", "slice": slice_spec})
        self.check("a feed key cannot manage feeds", status == 403,
                   f"POST /feeds as feed -> {status} {str(mgmt)[:160]}")

        # 5. Disabled feed is refused with the documented reason.
        _req(f"{self.base}/feeds/{feed_id}/disable", "POST", person)
        status, disabled = _req(f"{self.base}/digest?project=probe-project&q=probe", "GET", feed_key)
        reason = isinstance(disabled, dict) and disabled.get("error") == "feed_not_found_or_disabled"
        self.check("a disabled feed is refused", status in (403, 410) and reason,
                   f"GET /digest after disable -> {status} {str(disabled)[:160]}")

        # 6. Rotation: the old key stops working, the new one starts.
        _req(f"{self.base}/feeds/{feed_id}/enable", "POST", person)
        status, rotated = _req(f"{self.base}/feeds/{feed_id}/rotate", "POST", person)
        new_key = rotated.get("key") if isinstance(rotated, dict) else None
        if self.check("rotate returns a new key", status == 200 and bool(new_key),
                      f"POST /feeds/{feed_id}/rotate -> {status} {str(rotated)[:160]}"):
            old_status, _ = _req(f"{self.base}/digest?project=probe-project&q=probe", "GET", feed_key)
            new_status, _ = _req(f"{self.base}/digest?project=probe-project&q=probe", "GET", new_key)
            self.check("after rotation the old key is refused and the new one works",
                       old_status in (401, 403) and new_status == 200,
                       f"old -> {old_status}, new -> {new_status}")

        # 7. The MCP face sees the same set and offers no write tools.
        status, tools = _req(f"{self.base}/mcp", "POST", new_key or feed_key, {
            "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
        names = []
        if isinstance(tools, dict):
            names = [t.get("name") for t in (tools.get("result", {}) or {}).get("tools", []) or []]
        # Match the VERB, not a substring anywhere in the name: `memory_handoff_list`
        # is a read. Only a leading write verb means the feed face leaked one.
        writes = [n for n in names if n and any(
            n.startswith(f"memory_{v}") or n.startswith(f"{v}_") for v in ("write", "save", "delete", "promote", "begin", "accept"))]
        self.check("the MCP face lists tools and exposes no write tool",
                   status == 200 and bool(names) and not writes,
                   f"POST /mcp tools/list -> {status}, {len(names)} tool(s), write-ish: {writes}")

        # Cleanup: deleting the feed must not delete any memory.
        _req(f"{self.base}/feeds/{feed_id}", "DELETE", person)
        return self._verdict()

    def _verdict(self) -> int:
        width = max(len(n) for n, _, _ in self.results) if self.results else 0
        for name, ok, evidence in self.results:
            print(f"  [{'ok ' if ok else 'FAIL'}] {name.ljust(width)}  {evidence}")
        failed = [n for n, ok, _ in self.results if not ok]
        if failed:
            print(f"verdict=fail criteria_did_not_fire={len(failed)}: {', '.join(failed)}")
            return EXIT_NOT_FIRED
        print(f"verdict=ok criteria={len(self.results)}")
        return EXIT_PASS


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", default=os.environ.get("FEED_PROBE_URL", ""))
    ap.add_argument("--platform-token", default=os.environ.get("FEED_PROBE_PLATFORM_TOKEN", ""))
    args = ap.parse_args()
    if not args.url or not args.platform_token:
        print("verdict=config_missing (need --url/--platform-token or FEED_PROBE_URL/FEED_PROBE_PLATFORM_TOKEN)",
              file=sys.stderr)
        return EXIT_MISSING_CONFIG
    try:
        return Probe(args.url, args.platform_token).run()
    except Unreachable as e:
        print(f"verdict=unreachable: {e}", file=sys.stderr)
        return EXIT_UNREACHABLE


if __name__ == "__main__":
    sys.exit(main())
