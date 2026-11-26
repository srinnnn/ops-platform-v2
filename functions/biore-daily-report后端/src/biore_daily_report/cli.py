from __future__ import annotations

import json
import sys
import uuid
from collections.abc import Iterable
from datetime import date
from getpass import getpass
from pathlib import Path
from typing import Annotated

import typer
from pydantic import SecretStr
from rich.console import Console
from rich.table import Table

from .adapters.browser.authentication import AuthenticationError, Credentials
from .adapters.browser.collector import collect_page_data
from .adapters.excel.excel_recalculator import recalculate_workbook
from .adapters.excel.formula_repair import (
    repair_inventory_turnover_zero_guards,
    repair_mail_report_date,
    repair_sunscreen_ap,
)
from .adapters.excel.template_guard import (
    audit_calculated_formula_errors,
    copy_template,
    sha256_file,
)
from .adapters.excel.workbook_writer import save_workbook_atomic
from .application.acquisition import acquire_reports
from .application.pipeline import CONFIG_ROOT, run_pipeline, validate_run
from .core.models import Issue, Severity

app = typer.Typer(no_args_is_help=True, help="碧柔日报自动化系统")
console = Console()


def _prompt_credentials() -> Credentials:
    if not sys.stdin.isatty():
        raise AuthenticationError("隐藏输入需要本机交互式终端，不允许回退为明文输入")
    return Credentials(
        username=SecretStr(getpass("账号（隐藏输入）：")), password=SecretStr(getpass("密码："))
    )


@app.command("acquire-reports")
def acquire(
    report_date: Annotated[str, typer.Option("--date")],
    config: Annotated[Path, typer.Option(exists=True, dir_okay=False)],
    output_dir: Annotated[Path, typer.Option()] = Path("downloads"),
    prompt_credentials: Annotated[bool, typer.Option("--prompt-credentials")] = False,
) -> None:
    """独立登录/下载 I1–I4；验证文件结构和报告日期，不执行业务计算。"""
    try:
        acquisition = acquire_reports(
            _parse_date(report_date), config, output_dir,
            _prompt_credentials if prompt_credentials else Credentials.from_environment,
        )
    except Exception:
        console.print("[red]采集未完成：检查契约验证状态、本机凭据及登录验证码。[/red]")
        raise typer.Exit(1) from None
    console.print(f"[green]下载及日期校验完成：{acquisition.input_dir}[/green]")


def _show_issues(issues: Iterable[Issue]) -> None:
    table = Table("严重度", "代码", "说明", "位置")
    for issue in issues:
        table.add_row(issue.severity.value, issue.code, issue.message, issue.location or "")
    console.print(table)


def _parse_date(value: str) -> date:
    try:
        return date.fromisoformat(value)
    except ValueError as exc:
        raise typer.BadParameter("日期必须为 YYYY-MM-DD") from exc


@app.command()
def validate(
    report_date: Annotated[str, typer.Option("--date")],
    template: Annotated[Path, typer.Option(exists=True, dir_okay=False)],
    input_dir: Annotated[Path, typer.Option(exists=True, file_okay=False)],
    page_input: Annotated[Path | None, typer.Option(exists=True, dir_okay=False)] = None,
) -> None:
    """只执行输入、模板、映射和业务门禁。"""
    try:
        parsed_date = _parse_date(report_date)
        issues = validate_run(parsed_date, template, input_dir, page_input)
    except Exception as exc:
        console.print(f"[red]校验失败：{exc}[/red]")
        raise typer.Exit(1) from exc
    _show_issues(issues)
    if any(issue.severity == Severity.ERROR for issue in issues):
        raise typer.Exit(1)
    console.print("[green]输入门禁通过[/green]")


@app.command("collect-pages")
def collect_pages(
    report_date: Annotated[str, typer.Option("--date")],
    output_dir: Annotated[Path, typer.Option()] = Path("output"),
) -> None:
    """使用专用 Chrome 登录态读取 P1–P3 页面并保存证据。"""
    parsed_date = _parse_date(report_date)
    evidence = output_dir / parsed_date.isoformat() / "browser_evidence"
    data = collect_page_data(parsed_date, CONFIG_ROOT / "browser_selectors.yaml", evidence)
    console.print(f"[green]页面采集完成：{evidence / 'pages.json'}[/green]")
    console.print(data.model_dump(mode="json"))


@app.command()
def run(
    report_date: Annotated[str, typer.Option("--date")],
    template: Annotated[Path, typer.Option(exists=True, dir_okay=False)],
    input_dir: Annotated[Path | None, typer.Option(exists=True, file_okay=False)] = None,
    output_dir: Annotated[Path, typer.Option()] = Path("output"),
    page_input: Annotated[Path | None, typer.Option(exists=True, dir_okay=False)] = None,
    acquisition_config: Annotated[
        Path | None, typer.Option(exists=True, dir_okay=False)
    ] = None,
    prompt_credentials: Annotated[bool, typer.Option("--prompt-credentials")] = False,
    offline: Annotated[
        bool, typer.Option("--offline", help="仅使用本地文件，不启动后台采集")
    ] = False,
) -> None:
    """执行完整日报生成流程；不提供 page-input 时自动采集 P1–P3。"""
    parsed_date = _parse_date(report_date)
    if offline and (input_dir is None or page_input is None or acquisition_config is not None):
        raise typer.BadParameter(
            "--offline 必须提供 --input-dir 和 --page-input，不允许 --acquisition-config"
        )
    if (input_dir is None) == (acquisition_config is None):
        raise typer.BadParameter("--input-dir 与 --acquisition-config 必须且只能提供一个")
    browser_access = None
    acquisition_manifest = None
    if acquisition_config is not None:
        try:
            acquisition = acquire_reports(
                parsed_date, acquisition_config, Path("downloads"),
                _prompt_credentials if prompt_credentials else Credentials.from_environment,
            )
            input_dir = acquisition.input_dir
            browser_access = acquisition.browser_access
            acquisition_manifest = acquisition.manifest_path
        except Exception:
            console.print("[red]自动下载未完成，未进入日报生成；请核查采集契约及登录。[/red]")
            raise typer.Exit(1) from None
    assert input_dir is not None
    result = run_pipeline(
        parsed_date, template, input_dir, output_dir, page_input,
        browser_access=browser_access, acquisition_manifest=acquisition_manifest,
    )
    _show_issues(result.issues)
    console.print(f"状态：[bold]{result.status.value}[/bold]")
    if result.report_path:
        console.print(f"日报：{result.report_path}")
    console.print(f"异常清单：{result.exception_path}")
    console.print(f"审计清单：{result.manifest_path}")
    if result.status.value == "failed":
        raise typer.Exit(1)


@app.command()
def serve(
    host: Annotated[str, typer.Option()] = "127.0.0.1",
    port: Annotated[int, typer.Option(min=1, max=65535)] = 19102,
) -> None:
    """启动 FastAPI 文件制作入口，表格重算引擎由配置选择。"""
    import uvicorn

    from .web.app import create_app

    console.print(f"[green]日报界面：http://{host}:{port}[/green]")
    uvicorn.run(create_app(), host=host, port=port, access_log=True)


@app.command("check-deployment")
def check_deployment(
    probe: Annotated[bool, typer.Option("--probe")] = False,
    company_http: Annotated[bool, typer.Option("--company-http")] = False,
) -> None:
    """默认检查HTTPS；公司白名单HTTP显式选用独立检查档，不代替真实日报验收。"""
    from .application.deployment_check import inspect

    result = inspect(probe=probe, company_http=company_http)
    console.print_json(data=result)
    if not result["passed"]:
        raise typer.Exit(1)


@app.command("check-engine")
def check_engine(
    template: Annotated[Path, typer.Option(exists=True, dir_okay=False)],
    output_dir: Annotated[Path, typer.Option()] = Path("output/engine_checks"),
    config: Annotated[Path | None, typer.Option(exists=True, dir_okay=False)] = None,
) -> None:
    """只在副本上核验真实模板的全量重算和缓存，不生成业务日报。"""
    directory = output_dir.resolve() / uuid.uuid4().hex
    directory.mkdir(parents=True, exist_ok=False)
    target = directory / "template_compatibility.xlsx"
    summary: dict[str, object] = {"status": "failed", "template": str(template.resolve())}
    try:
        source_hash, _ = copy_template(template, target)
        # 采用与实际写入阶段相同、已批准的三类修复，避免历史 TODAY()
        # 在重算时跳到运行当天、超出模板月份而产生伪兼容错误。
        from openpyxl import load_workbook

        workbook = load_workbook(target, data_only=False)
        try:
            repaired = repair_sunscreen_ap(workbook)
            repaired.extend(repair_mail_report_date(workbook))
            repaired.extend(repair_inventory_turnover_zero_guards(workbook))
            save_workbook_atomic(workbook, target)
        finally:
            workbook.close()
        engine = recalculate_workbook(target, config)
        issues = audit_calculated_formula_errors(target, template)
        if sha256_file(template) != source_hash:
            raise RuntimeError("源模板发生变化，兼容核验未通过")
        summary.update({
            "status": "failed" if issues else "passed",
            "kind": engine.kind, "version": engine.version,
            "cached_formulas": engine.cached_formulas,
            "authorized_repairs": repaired,
            "template_hash": source_hash,
            "issues": [issue.model_dump(mode="json") for issue in issues],
        })
        _show_issues(issues)
    except Exception as exc:
        summary["error"] = str(exc)
        console.print(f"[red]引擎核验未完成：{exc}[/red]")
    summary_path = directory / "compatibility.json"
    summary_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    console.print(f"引擎核验记录：{summary_path}")
    if summary["status"] != "passed":
        raise typer.Exit(1)
    console.print("[green]模板副本重算及缓存核验通过；此结果不代表完整日报验收。[/green]")


if __name__ == "__main__":
    app()
