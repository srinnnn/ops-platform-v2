"""Packaged entry: own runtime, installation-relative records, local-only service."""
import argparse
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
from threading import Thread
from time import monotonic, sleep
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener
import webbrowser


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--no-browser', action='store_true')
    args = parser.parse_args()
    root = Path(__file__).resolve().parent
    try:
        if json.loads((root / 'INSTALLATION.json').read_text(encoding='utf-8')).get('status') != 'INSTALLED':
            raise ValueError('安装未完成，请重新运行安装程序')
        port = int(os.environ.get('ANF_PORT', '8765'))
        if not 1 <= port <= 65535:
            raise ValueError('端口必须为 1–65535')
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', port))
    except (OSError, ValueError) as exc:
        print(f'无法启动：{exc}。如果已启动，请使用已有窗口；端口冲突可设置 ANF_PORT。', file=sys.stderr)
        return 1
    env = os.environ.copy()
    env['ANF_INSTALL_ROOT'] = str(root)
    env['PYTHONUTF8'] = '1'
    env.setdefault('ANF_PROFILE_ROOT', str(Path(env['LOCALAPPDATA']) / 'ANF/profiles/review-v1'))
    url = f'http://127.0.0.1:{port}/'
    print(f'ANF 活动复核：{url}\n关闭此窗口或按 Ctrl+C 停止服务。', flush=True)
    process = subprocess.Popen([sys.executable, '-X', 'utf8', '-B', '-m', 'anf'], cwd=root, env=env)

    def open_page():
        opener = build_opener(ProxyHandler({}))
        deadline = monotonic() + 30
        while process.poll() is None and monotonic() < deadline:
            try:
                with opener.open(url, timeout=1) as response:
                    if response.status == 200:
                        webbrowser.open(url)
                        return
            except (URLError, OSError):
                sleep(0.3)

    if not args.no_browser:
        Thread(target=open_page, daemon=True).start()
    try:
        return process.wait()
    except KeyboardInterrupt:
        try:
            return process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            process.terminate()
            return process.wait(timeout=10)


if __name__ == '__main__':
    raise SystemExit(main())
