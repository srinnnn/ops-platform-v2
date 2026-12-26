"""Locked acceptance tests for REQ-20261226-11: align AF/HCO dispatch_issued_at with server HTTP Date."""
from __future__ import annotations

from pathlib import Path
import shutil
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend" / "frontend"
API_FILE = FRONTEND_DIR / "src" / "brands" / "af-hco" / "api.ts"
FORM_FILE = FRONTEND_DIR / "src" / "brands" / "af-hco" / "WorkbookForm.tsx"

VITEST_ACCEPTANCE = r'''import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {AF_BRAND_ID, scopeFor} from './constants';
import {reviewApi} from './api';

const scope = scopeFor(AF_BRAND_ID);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('REQ-20261226-11 server HTTP Date clock alignment', () => {
  it('aligns issuedAt() behind server clock when browser clock is 30s ahead of server', async () => {
    const serverTime = Date.parse('2026-12-26T05:45:10.000Z');
    // Browser clock is 30 seconds ahead of server!
    vi.setSystemTime(serverTime + 30_000);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({items: [{shop_id: scope.shop_id, label: 'ANF0S01'}]}), {
        status: 200,
        headers: {'Content-Type': 'application/json', Date: new Date(serverTime).toUTCString()},
      })
    );

    const api = reviewApi(scope, new AbortController().signal);
    await api.shop();

    const issuedMs = Date.parse(api.issuedAt());
    expect(Number.isFinite(issuedMs)).toBe(true);
    // Must never be in the server's future, and should sit within ~10s behind serverTime
    expect(issuedMs).toBeLessThanOrEqual(serverTime);
    expect(issuedMs).toBeGreaterThanOrEqual(serverTime - 15_000);
  });

  it('aligns issuedAt() with server clock when browser clock is 30s behind server', async () => {
    const serverTime = Date.parse('2026-12-26T05:45:10.000Z');
    vi.setSystemTime(serverTime - 30_000);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({items: [{shop_id: scope.shop_id, label: 'ANF0S01'}]}), {
        status: 200,
        headers: {'Content-Type': 'application/json', Date: new Date(serverTime).toUTCString()},
      })
    );

    const api = reviewApi(scope, new AbortController().signal);
    await api.shop();

    const issuedMs = Date.parse(api.issuedAt());
    expect(issuedMs).toBeLessThanOrEqual(serverTime);
    expect(issuedMs).toBeGreaterThanOrEqual(serverTime - 15_000);
  });

  it('falls back safely when Date header is missing or malformed', async () => {
    const localTime = Date.parse('2026-12-26T06:00:00.000Z');
    vi.setSystemTime(localTime);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({items: [{shop_id: scope.shop_id, label: 'ANF0S01'}]}), {
        status: 200,
        headers: {'Content-Type': 'application/json', Date: 'not-a-valid-date'},
      })
    );

    const api = reviewApi(scope, new AbortController().signal);
    await api.shop();

    const issuedMs = Date.parse(api.issuedAt());
    expect(issuedMs).toBeLessThanOrEqual(localTime);
    expect(issuedMs).toBeGreaterThanOrEqual(localTime - 15_000);
  });
});
'''


class TestREQ2026122611AfHcoServerClock(unittest.TestCase):
    def test_workbook_form_uses_api_issued_at(self) -> None:
        form_src = FORM_FILE.read_text(encoding="utf-8")
        self.assertIn("api.issuedAt()", form_src)
        self.assertNotIn("dispatch_issued_at: new Date().toISOString()", form_src)

        api_src = API_FILE.read_text(encoding="utf-8")
        self.assertIn("issuedAt", api_src)

    def test_locked_vitest_server_clock_alignment(self) -> None:
        if not (FRONTEND_DIR / "node_modules").exists():
            self.skipTest("frontend node_modules not installed in this local checkout")
        npx = shutil.which("npx") or shutil.which("npx.cmd")
        if not npx:
            self.skipTest("npx not available")
        temp_test = FRONTEND_DIR / "src" / "brands" / "af-hco" / ".acceptance_req_20261226_11.test.ts"
        temp_test.write_text(VITEST_ACCEPTANCE, encoding="utf-8")
        try:
            proc = subprocess.run(
                [npx, "vitest", "run", "src/brands/af-hco/.acceptance_req_20261226_11.test.ts"],
                cwd=str(FRONTEND_DIR),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
            )
        finally:
            temp_test.unlink(missing_ok=True)
        if proc.returncode != 0:
            self.fail(
                f"Locked REQ-20261226-11 Vitest acceptance test failed (exit {proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )


if __name__ == "__main__":
    unittest.main()
