#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""DAM 批量上传图片自动化脚本。

真实业务场景下把本地目录/文件列表中的大量图片批量上传到指定图池。
复用 server.py 的 DamClient，链路与页面一致（sts/init → OSS 直传 → sts/complete），
但按子批次合并申请 STS、并行直传，并支持重试、断点续传、干跑与审计报告。

安全约束：
- 目标图池默认必须在本机配置 allowed_folder_ids 白名单内；不在白名单需加 --yes 显式确认。
- Key/Secret 只在本机内存中使用，绝不写入日志、终端或报告文件。

示例：
  python dam_batch_upload.py --folder-id 6656 --input D:\\images\\batch01 --recursive
  python dam_batch_upload.py --folder-id 6656 --input D:\\images\\batch01 --dry-run
  python dam_batch_upload.py --folder-id 6656 --input D:\\images\\batch01 --resume --tag-ids 13,14
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import sys
import time
from pathlib import Path
from typing import Any

from server import DamClient, DamError, load_config

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_REPORT_DIR = BASE_DIR / "batch_upload_reports"

IMAGE_EXTENSIONS = {
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff",
    ".jfif", ".heic", ".avif", ".svg",
}


def collect_files(input_path: Path, recursive: bool) -> list[Path]:
    if input_path.is_file():
        return [input_path]
    if not input_path.is_dir():
        raise SystemExit(f"输入路径不存在：{input_path}")
    if recursive:
        files = [p for p in input_path.rglob("*") if p.is_file()]
    else:
        files = [p for p in input_path.iterdir() if p.is_file()]
    return sorted(files, key=str)


def guess_mime(path: Path) -> str | None:
    return mimetypes.guess_type(path.name)[0] or None


def plan_files(
    files: list[Path],
    max_file_size: int | None,
    allowed_prefixes: list[str] | None,
) -> tuple[list[tuple[Path, str]], list[dict[str, Any]]]:
    """返回 (可上传列表, 跳过清单)。可上传项为 (路径, 原始文件名)。"""
    effective_prefixes: list[str] | None = None
    if allowed_prefixes:
        effective_prefixes = [p for p in allowed_prefixes if str(p).strip() and str(p).strip() != "*"]
    ready: list[tuple[Path, str]] = []
    skipped: list[dict[str, Any]] = []
    for path in files:
        suffix = path.suffix.lower()
        mime = guess_mime(path)
        if suffix not in IMAGE_EXTENSIONS:
            skipped.append({"file": str(path), "reason": f"扩展名 {suffix or '(无)'} 不在图片白名单内"})
            continue
        if effective_prefixes and mime is None:
            skipped.append({"file": str(path), "reason": "无法识别 MIME 类型"})
            continue
        if effective_prefixes and mime is not None and not any(mime.startswith(p) for p in effective_prefixes):
            skipped.append({"file": str(path), "reason": f"MIME {mime} 不在服务端允许范围 {effective_prefixes} 内"})
            continue
        size = path.stat().st_size
        if max_file_size is not None and size > max_file_size:
            skipped.append({"file": str(path), "reason": f"大小 {size} 超过服务端上限 {max_file_size}"})
            continue
        ready.append((path, path.name))
    return ready, skipped


def check_target_folder(config: dict[str, Any], folder_id: int, yes: bool) -> None:
    allowed = {int(item) for item in config.get("allowed_folder_ids", []) if str(item).strip()}
    if folder_id in allowed:
        return
    if yes:
        print(f"⚠️  目标图池 {folder_id} 不在 allowed_folder_ids 白名单内，已用 --yes 显式确认继续。")
        return
    raise SystemExit(
        f"目标图池 {folder_id} 不在本机配置 allowed_folder_ids 白名单 {sorted(allowed)} 中。\n"
        "如确认无误，请将该图池加入白名单，或使用 --yes 显式确认。"
    )


def load_resume_entries(resume: str | None, report_dir: Path) -> set[str]:
    if not resume:
        return set()
    if resume == "auto":
        candidates = sorted(report_dir.glob("manifest_*.jsonl"))
        if not candidates:
            raise SystemExit("未找到可续传的 manifest 文件。")
        path = candidates[-1]
    else:
        path = Path(resume)
    entries: set[str] = set()
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if obj.get("status") == "uploaded" and obj.get("file"):
                entries.add(str(Path(obj["file"])))
    except OSError as exc:
        raise SystemExit(f"读取续传清单失败：{exc}")
    print(f"ℹ️  断点续传：已加载 {len(entries)} 条成功记录，对应文件将跳过。")
    return entries


def bind_tags_for(client: DamClient, results: list[dict[str, Any]], tag_ids: list[int]) -> None:
    for item in results:
        if item["status"] != "uploaded":
            continue
        asset = item.get("asset") or {}
        asset_id = asset.get("id")
        if asset_id is None:
            item["tagError"] = "后端未返回 assetId，跳过标签绑定"
            continue
        try:
            bound = client.bind_tags(int(asset_id), tag_ids)
            item["tagError"] = None
            item["boundTags"] = (bound or {}).get("tags") or tag_ids
        except DamError as exc:
            item["tagError"] = f"{exc.code}: {exc.message}"


def main() -> int:
    parser = argparse.ArgumentParser(
        description="DAM 批量上传图片自动化脚本（sts/init → OSS 直传 → sts/complete）",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--input", required=True, help="图片文件或目录路径")
    parser.add_argument("--folder-id", type=int, required=True, help="目标图池 folderId")
    parser.add_argument("--recursive", action="store_true", help="递归读取子目录")
    parser.add_argument("--batch-size", type=int, default=50, help="每个 STS 子批次的文件数")
    parser.add_argument("--workers", type=int, default=4, help="OSS 并行上传线程数")
    parser.add_argument("--retries", type=int, default=2, help="单文件上传失败重试次数")
    parser.add_argument("--tag-ids", default="", help="上传成功后自动绑定的标签 ID，逗号分隔")
    parser.add_argument("--dry-run", action="store_true", help="只做发现与预检，不写入 DAM")
    parser.add_argument(
        "--resume", nargs="?", const="auto", default=None, metavar="MANIFEST",
        help="跳过指定（或最新）断点清单中已成功的文件",
    )
    parser.add_argument("--report-dir", default=str(DEFAULT_REPORT_DIR), help="报告与断点清单输出目录")
    parser.add_argument("--yes", action="store_true", help="目标图池不在白名单时显式确认继续")
    parser.add_argument("--quiet", action="store_true", help="只打印错误与汇总")
    args = parser.parse_args()

    tag_ids = [int(x) for x in args.tag_ids.split(",") if x.strip()]
    config = load_config()
    client = DamClient(config)
    check_target_folder(config, args.folder_id, args.yes)

    input_path = Path(args.input)
    files = collect_files(input_path, args.recursive)
    if not files:
        print("未发现任何文件。")
        return 2

    # 读取服务端上传限制（只读）；失败时退化为仅扩展名校验
    max_file_size: int | None = None
    allowed_prefixes: list[str] | None = None
    try:
        upload_config = client.request("GET", "upload/config")
        raw_max = (upload_config or {}).get("maxFileSize")
        if raw_max is not None:
            max_file_size = int(raw_max)
        raw_prefixes = (upload_config or {}).get("allowedMimePrefixes")
        if isinstance(raw_prefixes, list):
            allowed_prefixes = [str(p) for p in raw_prefixes]
    except DamError as exc:
        print(f"⚠️  读取上传配置失败（{exc.code}），将仅按本地扩展名白名单预检。")

    ready, skipped = plan_files(files, max_file_size, allowed_prefixes)
    total_bytes = sum(p.stat().st_size for p, _ in ready)
    print(
        f"发现 {len(files)} 个文件：可上传 {len(ready)} 个（共 {total_bytes / 1024 / 1024:.1f} MB），"
        f"跳过 {len(skipped)} 个"
    )
    if skipped and not args.quiet:
        for item in skipped:
            print(f"  ⏭️  {item['file']}：{item['reason']}")

    if args.dry_run:
        print("\n[DRY RUN] 以下文件将被上传（未执行任何写入）：")
        for path, name in ready:
            print(f"  {path}  ->  {name}")
        print(f"\n[DRY RUN] 目标图池 {args.folder_id}，批次数 {args.batch_size}，并行 {args.workers}。")
        return 0

    resumed = load_resume_entries(args.resume, Path(args.report_dir))
    todo: list[tuple[Path, str]] = []
    for path, name in ready:
        if str(path) in resumed:
            continue
        todo.append((path, name))
    resumed_count = len(ready) - len(todo)
    if resumed_count:
        print(f"ℹ️  跳过已成功文件 {resumed_count} 个，本次待上传 {len(todo)} 个")
    if not todo:
        print("没有需要上传的文件。")
        return 0

    report_dir = Path(args.report_dir)
    report_dir.mkdir(parents=True, exist_ok=True)
    manifest = report_dir / f"manifest_{time.strftime('%Y%m%d-%H%M%S')}.jsonl"
    report = {
        "started_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "folder_id": args.folder_id,
        "input": str(input_path),
        "recursive": args.recursive,
        "batch_size": args.batch_size,
        "workers": args.workers,
        "retries": args.retries,
        "tag_ids": tag_ids,
        "results": [],
        "skipped": skipped,
    }

    print(f"上传开始：目标图池 {args.folder_id}，共 {len(todo)} 个文件，批次 {args.batch_size}，并行 {args.workers}")
    print(f"断点清单：{manifest}")

    def on_progress(n: int, total: int, item: dict[str, Any]) -> None:
        asset = item.get("asset") or {}
        manifest_line = {
            "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
            "file": item["file"],
            "folder_id": args.folder_id,
            "status": item["status"],
            "error": item.get("error"),
            "asset_id": asset.get("id"),
            "upload_batch_id": item.get("uploadBatchId", ""),
        }
        with manifest.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(manifest_line, ensure_ascii=False) + "\n")
        if args.quiet:
            return
        if item["status"] == "uploaded":
            print(f"  [{n}/{total}] ✅ {item['file']} -> assetId={asset.get('id')}")
        else:
            print(f"  [{n}/{total}] ❌ {item['file']} -> {item.get('error') or '失败'}")

    try:
        results = client.upload_files_batch(
            args.folder_id,
            todo,
            batch_size=args.batch_size,
            workers=args.workers,
            retries=args.retries,
            on_progress=on_progress,
        )
    except DamError as exc:
        print(f"❌ 批量上传中止：{exc.code} {exc.message}")
        return 1

    if tag_ids:
        print(f"绑定标签 {tag_ids} 到已上传素材…")
        bind_tags_for(client, results, tag_ids)

    report["results"] = results
    report["finished_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    report["summary"] = {
        "total": len(results),
        "uploaded": sum(1 for r in results if r["status"] == "uploaded"),
        "failed": sum(1 for r in results if r["status"] == "failed"),
        "skipped_precheck": len(skipped),
        "resumed": resumed_count,
    }
    report_path = report_dir / f"report_{time.strftime('%Y%m%d-%H%M%S')}.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    print("\n" + "=" * 70)
    print("批量上传汇总")
    print("=" * 70)
    for item in results:
        icon = "✅" if item["status"] == "uploaded" else "❌"
        asset = item.get("asset") or {}
        if item["status"] == "uploaded":
            detail = f"assetId={asset.get('id')}"
        else:
            detail = item.get("error") or ""
        tag = ""
        if item.get("tagError"):
            tag = f"  标签失败: {item['tagError']}"
        elif item.get("boundTags"):
            tag = f"  标签: {item['boundTags']}"
        print(f"{icon} {item['file']} -> {detail}{tag}")

    print(
        f"\n上传成功 {report['summary']['uploaded']} / 失败 {report['summary']['failed']} / "
        f"预检跳过 {len(skipped)} / 断点跳过 {resumed_count}"
    )
    print(f"报告：{report_path}")
    print(f"断点清单（供 --resume 续传）：{manifest}")
    return 0 if report["summary"]["failed"] == 0 else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("\n用户中断。")
        raise SystemExit(1)
