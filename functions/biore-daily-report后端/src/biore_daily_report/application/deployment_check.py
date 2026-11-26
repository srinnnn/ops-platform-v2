"""Read-only deployment preflight, separate from real report and SSO acceptance."""

from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import urlopen
from zipfile import ZipFile

import yaml

from .. import __version__
from ..web.auth import AuthSettings
from ..web.extension_package import EXTENSION_VERSION, build_extension, validate_origin


def inspect(*, probe: bool = False, company_http: bool = False) -> dict[str, object]:
    settings = AuthSettings.environment()
    origin, login = urlsplit(settings.public_origin), urlsplit(settings.login_url)
    checks = {
        "portal_mode": settings.mode == "portal",
        "independent_service_key_configured": len(settings.service_key) >= 32,
        "public_https_origin": bool(
            origin.scheme == "https"
            and origin.hostname
            and origin.hostname not in {"localhost", "127.0.0.1", "::1"}
            and origin.path in {"", "/"}
            and not origin.query
            and not origin.fragment
            and not origin.username
            and not origin.password
        ),
        "portal_cookie_same_hostname": origin.hostname == login.hostname
        and login.scheme == "https",
        "template_readable": Path(os.getenv("BIORE_TEMPLATE", "__not_configured__")).is_file(),
    }
    origin_check = "public_https_origin"
    if company_http:
        # A distinct, explicitly selected profile; HTTPS remains the default requirement.
        origin_check = "company_http_origin_opted_in"
        checks.pop("public_https_origin")
        try:
            validate_origin(
                settings.public_origin, allowed_http_origin=settings.allowed_http_origin,
            )
            checks[origin_check] = bool(
                origin.scheme == "http"
                and origin.hostname not in {"localhost", "127.0.0.1", "::1"}
                and settings.public_origin.rstrip("/") == settings.allowed_http_origin.rstrip("/")
            )
        except ValueError:
            checks[origin_check] = False
        checks["portal_cookie_same_hostname"] = (
            origin.hostname == login.hostname and origin.scheme == login.scheme == "http"
            and not login.username and not login.password
        )
    try:
        with ZipFile(io.BytesIO(build_extension(
            settings.public_origin, allowed_http_origin=settings.allowed_http_origin,
        ))) as archive:
            config = json.loads(archive.read("biore-collector/server-config.json"))
            manifest = json.loads(archive.read("biore-collector/manifest.json"))
            checks["extension_bound_to_public_origin"] = (
                config["server_origin"] == settings.public_origin.rstrip("/")
                and manifest["version"] == config["version"] == EXTENSION_VERSION
            )
    except (ValueError, OSError, KeyError):
        checks["extension_bound_to_public_origin"] = False
    config_root = Path(os.getenv("BIORE_CONFIG_ROOT", "config"))
    engine_path = Path(
        os.getenv("BIORE_SPREADSHEET_CONFIG", str(config_root / "spreadsheet_engine.yaml"))
    )
    try:
        engine = yaml.safe_load(engine_path.read_text(encoding="utf-8"))
        checks["libreoffice_backend"] = engine["backend"] == "libreoffice"
        checks["libreoffice_executable"] = shutil.which(engine["executable"]) is not None
        uno = subprocess.run(
            [engine["python"], "-c", "import uno"], capture_output=True, timeout=10, check=False
        )
        checks["uno_import"] = uno.returncode == 0
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
        checks["engine_configuration"] = False
    if probe:
        if not checks[origin_check]:
            checks["https_probe"] = False
        else:
            for route, expected in (("health", 200), ("public-config", 200), ("session", 401)):
                try:
                    with urlopen(
                        settings.public_origin.rstrip("/") + "/api/" + route, timeout=10
                    ) as response:
                        status = response.status
                        payload = json.loads(response.read(32768))
                    if route == "health":
                        valid = payload.get("status") == "ok"
                    elif route == "public-config":
                        valid = (
                            payload.get("extension_version") == EXTENSION_VERSION
                            and payload.get("mode") == "portal"
                        )
                    else:
                        valid = False
                    checks["http_" + route] = status == expected and valid
                except HTTPError as exc:
                    checks["http_" + route] = exc.code == expected
                except (URLError, TimeoutError, OSError, ValueError):
                    checks["http_" + route] = False
    return {
        "version": __version__,
        "deployment_profile": "company_http" if company_http else "https",
        "passed": all(checks.values()),
        "checks": checks,
        "real_report_and_two_user_acceptance": "pending",
    }
