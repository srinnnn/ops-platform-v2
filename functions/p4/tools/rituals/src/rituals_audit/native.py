"""Chrome native host for local-only, post-listing price inspection."""
import base64
import getpass
import hashlib
import json
import os
import re
import sqlite3
import struct
import sys
import uuid
from pathlib import Path

from pydantic import ValidationError

from . import __version__
from .engine import verify
from .local_audit import LocalAudit
from .models import Action, ConfirmStandard, ControlLevel, PreflightRequest, ProductBinding, Snapshot, StandardRow, canonical, fingerprint
from .pdf_source import extract_pdf, page_markdown, parse_page_ranges, render_page
from .batch import Catalogue, verify_batch, render_report
from .audit_events import context_for, OPERATIONS, operation_summary, result_summary
from .business_audit import BusinessAudit, HEADERS as AUDIT_HEADERS, select_rows, csv_bytes, html_bytes, stamp
from .workspace import Workspaces
from .maintenance import default_home, inspect_home, backup_home
from .p4_archive import freeze_standard, save_batch, write_bytes

MAX_REQUEST = 1024 * 1024
MAX_RESPONSE = 1024 * 1024


class NativeService:
    def __init__(self, home: Path, origin: str):
        self.home = Path(home).resolve()
        config = json.loads((self.home / "client.json").read_text(encoding="utf-8-sig"))
        if origin not in config.get("allowed_origins", []) or not re.fullmatch(r"chrome-extension://[a-p]{32}/", origin):
            raise ValueError("EXTENSION_ORIGIN_NOT_APPROVED")
        self.device_id = config["device_id"]
        self.evidence = self.home / "evidence"
        self.evidence.mkdir(parents=True, exist_ok=True)
        self.audit = LocalAudit(self.home)
        self.workspaces = Workspaces(self.audit)
        self.imports: dict[str, dict] = {}

    def local_pdf(self, digest: str) -> Path:
        if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise ValueError("INVALID_DOCUMENT_ID")
        path = self.evidence / (digest + ".pdf")
        if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError("LOCAL_EVIDENCE_MISSING_OR_CHANGED")
        return path

    def extraction(self, digest: str) -> dict:
        self.local_pdf(digest)
        cached = self.evidence / (digest + ".candidates.json")
        if not cached.exists():
            cached.write_bytes(canonical(extract_pdf(self.local_pdf(digest))))
        return json.loads(cached.read_bytes())

    def handle(self, message: dict):
        if not isinstance(message, dict) or set(message) - {"id", "op", "payload", "context"}:
            raise ValueError("INVALID_MESSAGE")
        op, payload = message.get("op"), message.get("payload", {})
        if not isinstance(payload, dict): raise ValueError("INVALID_PAYLOAD")
        context = context_for(message.get("context"), self.device_id, str(message.get("id", ""))[:160])
        if op in ("audit_business", "export_audit_csv", "open_audit_file"):
            for key in ("batch_id", "standard_id", "run_id", "document_sha256", "documents", "selected_pages", "page", "code", "channel"):
                context[key] = None
        if op in ("audit_query", "audit_export") and isinstance(payload.get("filters"), dict):
            targets = {k: v for k, v in payload["filters"].items()
                       if k in ("batch_id", "standard_id", "run_id", "document_sha256") and isinstance(v, str) and v}
            if targets:
                for key in ("batch_id", "standard_id", "run_id", "document_sha256", "documents", "selected_pages", "page", "code", "channel"):
                    context[key] = None
                context.update(targets)
        for key in ("batch_id", "standard_id", "run_id", "document_sha256", "page", "documents", "selected_pages"):
            if key in payload: context[key] = payload[key]
        if context.get("run_id"):
            record = self.audit.db.execute("SELECT standard_id FROM batch_runs WHERE id=? UNION ALL SELECT standard_id FROM runs WHERE id=?",
                                          (context["run_id"], context["run_id"])).fetchone()
            if record: context["standard_id"] = record["standard_id"]
        if context.get("standard_id"):
            record = self.audit.db.execute("SELECT batch_id,manifest FROM standards WHERE id=?", (context["standard_id"],)).fetchone()
            if record:
                manifest = json.loads(record["manifest"])
                context.update(batch_id=record["batch_id"], documents=manifest["source_digests"], selected_pages=manifest["selected_pages"])
        previous = self.audit.context
        self.audit.context = context
        action = OPERATIONS.get(op)
        try:
            if action:
                self.audit.append("operation.requested", {"action": action, "phase": "requested", "request": operation_summary(payload)})
            try:
                result = self._handle({k:v for k,v in message.items() if k != "context"})
            except Exception as error:
                if action:
                    reason = str(error) if isinstance(error, ValueError) and re.fullmatch(r"[A-Z0-9_]{1,100}", str(error)) else type(error).__name__
                    self.audit.append("operation.failed", {"action": action, "phase": "failed", "error": reason})
                raise
            if action:
                summary = result_summary(result)
                for key in ("standard_id", "run_id", "document_sha256"):
                    if key in summary: self.audit.context[key] = summary[key]
                self.audit.append("operation.succeeded", {"action": action, "phase": "succeeded", "result": summary})
            return result
        finally:
            self.audit.context = previous

    def _handle(self, message: dict):
        if not isinstance(message, dict) or set(message) - {"id", "op", "payload"}:
            raise ValueError("INVALID_MESSAGE")
        op, payload = message.get("op"), message.get("payload", {})
        if not isinstance(payload, dict): raise ValueError("INVALID_PAYLOAD")
        if op == "health":
            return {"version": __version__, "device_id": self.device_id, "actor": getpass.getuser(),
                    "audit": self.audit.check(), "storage": "local", "pending_audit_events": 0,
                    "production_enforcement_certified": False}
        if op == "queue_event":
            event_id = payload.get("event_id")
            if not isinstance(event_id, str) or not re.fullmatch(r"[A-Za-z0-9-]{8,100}", event_id):
                raise ValueError("INVALID_EVENT_ID")
            event_type = payload.get("event_type", "client.event")
            if not isinstance(event_type, str) or not re.fullmatch(r"[a-z][a-z0-9_.]{1,100}", event_type):
                raise ValueError("INVALID_EVENT_TYPE")
            return self.audit.append(event_type, payload, event_id)
        if op == "audit_query":
            return self.audit.query(payload)
        if op == "work_load": return self.workspaces.load()
        if op == "work_save": return self.workspaces.save(payload)
        if op == "work_new": return self.workspaces.start(payload)
        if op == "open_audit_folder":
            if os.name != "nt": raise ValueError("FILE_OPEN_REQUIRES_WINDOWS")
            os.startfile(str(self.home)); return {"opened":True}
        if op in ("audit_business", "export_audit_csv"):
            if set(payload) - {"batch_id", "unassigned", "offset", "limit", "snapshot_seq"} or \
                    ("batch_id" in payload and (not isinstance(payload["batch_id"], str) or len(payload["batch_id"]) > 500)) or \
                    ("unassigned" in payload and type(payload["unassigned"]) is not bool):
                raise ValueError("INVALID_AUDIT_FILTERS")
            if "snapshot_seq" in payload and (type(payload["snapshot_seq"]) is not int or payload["snapshot_seq"] < 0):
                raise ValueError("INVALID_AUDIT_PAGE")
            source = BusinessAudit.from_audit(self.audit,payload.get("snapshot_seq"))
            rows = select_rows(source.rows(), payload)
            if op == "audit_business":
                offset, limit = payload.get("offset", 0), payload.get("limit", 50)
                if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 100:
                    raise ValueError("INVALID_AUDIT_PAGE")
                # Stable chronological rows, across every saved version and verification.
                output=[]; total=0; budget=0; page_full=False
                for row in rows:
                    total += 1
                    if total <= offset or len(output) >= limit or page_full: continue
                    row=[v[:3000]+"…（完整内容见CSV）" if isinstance(v,str) and len(v)>3000 else v for v in row]
                    size=len(canonical(row))
                    if budget+size > 500000: page_full=True;continue
                    output.append(row);budget+=size
                return {"headers": AUDIT_HEADERS, "rows": output, "total": total,
                    "next_offset": offset+len(output) if offset+len(output) < total else None,
                    "batches": source.batches(), "run_count": len(source.run_standard), "snapshot_seq":source.snapshot_seq,
                    "storage":{"home":str(self.home),"database":str(self.audit.path),"exports":str(self.home/"exports")}}
            rows=list(rows)
            title="未归属批次操作审计" if payload.get("unassigned") else ("批次 "+payload["batch_id"]+" 价格与操作审计") if payload.get("batch_id") else "全部批次价格与操作审计"
            folder=self.home / "exports";folder.mkdir(exist_ok=True)
            import time
            label="未归属批次审计" if payload.get("unassigned") else "单批次审计" if payload.get("batch_id") else "全部批次审计"
            prefix=label+"_"+stamp(time.time()).replace("-", "").replace(":", "").replace(" ", "_").replace(".", "_")+"_"+uuid.uuid4().hex[:6]
            files={}
            for ext,raw in (("csv",csv_bytes(rows)),("html",html_bytes(rows,title))):
                target=folder/(prefix+"."+ext)
                with target.open("xb") as file:file.write(raw);file.flush();os.fsync(file.fileno())
                files[ext]={"path":str(target),"sha256":hashlib.sha256(raw).hexdigest()}
            receipt=self.audit.append("audit.business_exported", {"batch_id":payload.get("batch_id"),
                "unassigned":payload.get("unassigned",False),"row_count":len(rows),"files":files})
            return {"files":files,"row_count":len(rows),"audit_event":receipt}
        if op == "open_audit_file":
            raw=payload.get("path")
            if not isinstance(raw,str): raise ValueError("INVALID_EXPORT_PATH")
            target=Path(raw).resolve()
            if target.parent != (self.home/"exports").resolve() or target.suffix not in (".csv",".html") or not target.is_file():
                raise ValueError("INVALID_EXPORT_PATH")
            if os.name != "nt":raise ValueError("FILE_OPEN_REQUIRES_WINDOWS")
            os.startfile(str(target))
            return {"opened":True}
        if op == "audit_run":
            identifier = payload.get("run_id")
            record = self.audit.db.execute("SELECT * FROM batch_runs WHERE id=?", (identifier,)).fetchone()
            if record is None: raise ValueError("BATCH_RUN_NOT_FOUND")
            standard, manifest = self.audit.get_standard(record["standard_id"], require_active=False)
            return {"run_id": identifier, "standard_id": record["standard_id"], "batch_id": standard["batch_id"],
                    "at": record["at"], "result": json.loads(record["result"]), "manifest": manifest}
        if op == "audit_export":
            # The complete chain is copied, including records outside the current display filter.
            filters = payload.get("filters", {})
            self.audit.validate_filters(filters)
            self.audit.append("audit.export_prepared", {"filters": filters})
            archive = self.audit.archive()
            archive["selection"] = filters
            archive["evidence"] = [{"sha256": p.stem, "intact": hashlib.sha256(p.read_bytes()).hexdigest() == p.stem}
                                   for p in self.evidence.glob("*.pdf")]
            folder = self.home / "exports"; folder.mkdir(exist_ok=True)
            target = folder / ("timeline-" + uuid.uuid4().hex + ".json")
            raw = canonical(archive)
            with target.open("xb") as file: file.write(raw); file.flush(); os.fsync(file.fileno())
            receipt = self.audit.append("audit.timeline_exported", {"path": str(target), "sha256": hashlib.sha256(raw).hexdigest(),
                                      "event_count": archive["chain"]["event_count"], "filters": filters})
            return {"path": str(target), "sha256": hashlib.sha256(raw).hexdigest(), "audit_event": receipt,
                    "event_count": archive["chain"]["event_count"]}
        if op == "pdf_begin":
            size = payload.get("size")
            if type(size) is not int or not 1 <= size <= 50 * 1024 * 1024: raise ValueError("INVALID_PDF_SIZE")
            if len(self.imports) >= 2: raise ValueError("TOO_MANY_IMPORTS")
            token = uuid.uuid4().hex
            path = self.evidence / (token + ".upload")
            path.touch(exist_ok=False)
            name = payload.get("filename")
            if name is not None and (not isinstance(name,str) or len(name)>180 or
                                     not name.lower().endswith(".pdf") or re.search(r'[\\/:*?"<>|\x00-\x1f]', name)):
                path.unlink()
                raise ValueError("INVALID_PDF_NAME")
            self.imports[token] = {"path": path, "size": size, "written": 0, "filename": name}
            return {"import_id": token}
        if op == "pdf_chunk":
            item = self.imports.get(payload.get("import_id"))
            if item is None: raise ValueError("INVALID_IMPORT_ID")
            if payload.get("offset") != item["written"]: raise ValueError("PDF_CHUNK_OFFSET_MISMATCH")
            try: data = base64.b64decode(payload.get("base64", ""), validate=True)
            except Exception as error: raise ValueError("INVALID_BASE64_CHUNK") from error
            if not data or len(data) > 180000 or item["written"] + len(data) > item["size"]:
                raise ValueError("INVALID_PDF_CHUNK")
            with item["path"].open("ab") as target: target.write(data)
            item["written"] += len(data)
            return {"received": item["written"]}
        if op == "pdf_cancel":
            item = self.imports.pop(payload.get("import_id"), None)
            if item: item["path"].unlink(missing_ok=True)
            return {"cancelled": bool(item)}
        if op == "pdf_finish":
            item = self.imports.get(payload.get("import_id"))
            if item is None: raise ValueError("INVALID_IMPORT_ID")
            if item["written"] != item["size"]: raise ValueError("PDF_IMPORT_INCOMPLETE")
            data = item["path"].read_bytes()
            if not data.startswith(b"%PDF-"): raise ValueError("INVALID_PDF_HEADER")
            digest = hashlib.sha256(data).hexdigest()
            target = self.evidence / (digest + ".pdf")
            if target.exists(): self.local_pdf(digest); item["path"].unlink()
            else: os.replace(item["path"], target)
            name_file = self.evidence / (digest + ".filename")
            if item["filename"] and not name_file.exists():
                try:
                    write_bytes(name_file, item["filename"].encode())
                except (OSError, ValueError):
                    self.audit.append("source.original_name_unavailable", {"sha256": digest})
            del self.imports[payload["import_id"]]
            extracted = extract_pdf(target)
            (self.evidence / (digest + ".candidates.json")).write_bytes(canonical(extracted))
            self.audit.context["document_sha256"] = digest
            self.audit.append("source.imported", {"sha256": digest, "size": len(data), "pages": extracted.page_count})
            return {"document_sha256": digest, "pages": extracted.page_count,
                    "candidate_count": len(extracted.candidates), "approved": False}
        if op == "pdf_select_pages":
            digest = payload.get("document_sha256")
            extracted = self.extraction(digest)
            pages = parse_page_ranges(payload.get("range"), extracted["page_count"])
            self.audit.append("source.pages_selected", {"sha256": digest, "pages": pages,
                "unselected_count": extracted["page_count"] - len(pages)})
            return {"document_sha256": digest, "selected_pages": pages,
                    "candidates": [c for c in extracted["candidates"] if c["regions"][0]["page"] in pages],
                    "unselected_page_count": extracted["page_count"] - len(pages)}
        if op == "pdf_candidates":
            digest, page = payload.get("document_sha256"), payload.get("page")
            extracted = self.extraction(digest)
            if type(page) is not int or not 1 <= page <= extracted["page_count"]: raise ValueError("PAGE_OUT_OF_RANGE")
            return {"document_sha256": digest, "page": page, "page_count": extracted["page_count"],
                    "review": extracted["page_reviews"][page - 1], "warnings": extracted["warnings"],
                    "candidates": [c for c in extracted["candidates"] if c["regions"][0]["page"] == page]}
        if op == "pdf_markdown":
            path, page = self.local_pdf(payload.get("document_sha256")), payload.get("page")
            if type(page) is not int: raise ValueError("PAGE_OUT_OF_RANGE")
            markdown = page_markdown(path, page)
            if len(markdown) > 300000: raise ValueError("PAGE_TEXT_TOO_LARGE")
            return {"page": page, "markdown": markdown, "approved": False}
        if op == "pdf_page":
            path, page = self.local_pdf(payload.get("document_sha256")), payload.get("page")
            if type(page) is not int: raise ValueError("PAGE_OUT_OF_RANGE")
            target = self.evidence / (path.stem + "-page-" + str(page) + ".png")
            render_page(path, page, target)
            encoded = base64.b64encode(target.read_bytes()).decode()
            if len(encoded) > 900000: raise ValueError("PAGE_IMAGE_TOO_LARGE")
            return {"page": page, "mime": "image/png", "base64": encoded}
        if op == "confirm_standard":
            if set(payload) != {"batch_id", "documents", "selected_pages", "scope_attested", "page_reviews", "page_notes", "rows", "excluded_codes"}:
                raise ValueError("INVALID_STANDARD_REVIEW")
            documents, selected = payload["documents"], payload["selected_pages"]
            if not isinstance(documents, list) or not documents or len(set(documents)) != len(documents) or \
                    not isinstance(selected, dict) or set(selected) != set(documents):
                raise ValueError("INVALID_SOURCE_DOCUMENTS")
            if not isinstance(payload["scope_attested"], dict) or \
                    any(payload["scope_attested"].get(digest) is not True for digest in documents):
                raise ValueError("PAGE_SCOPE_ATTESTATION_REQUIRED")
            candidates, original = set(), []
            for digest in documents:
                path = self.local_pdf(digest)
                extracted = extract_pdf(path)
                pages = selected[digest]
                if not isinstance(pages, list) or not pages or any(type(n) is not int for n in pages) or \
                        sorted(set(pages)) != pages or pages[0] < 1 or pages[-1] > extracted.page_count:
                    raise ValueError("INVALID_SELECTED_PAGES")
                if sorted(payload["page_reviews"].get(digest, [])) != pages:
                    raise ValueError("SELECTED_PAGES_REQUIRE_CONFIRMATION")
                notes = payload["page_notes"].get(digest, {})
                for review in extracted.page_reviews:
                    if review.page in pages and ("TEXT_UNAVAILABLE_MANUAL_REVIEW_REQUIRED" in review.reasons or
                        "IMAGE_CONTENT_REQUIRES_VISUAL_REVIEW" in review.reasons) and not (
                            notes.get(str(review.page), notes.get(review.page, "")) or "").strip():
                        raise ValueError("IMAGE_PAGE_REVIEW_NOTE_REQUIRED")
                candidates.update(c.code for c in extracted.candidates if c.regions[0].page in pages)
                original.append({"document_sha256": digest, "selected_pages": pages,
                    "markdown_sha256": {str(page): hashlib.sha256(page_markdown(path, page).encode()).hexdigest() for page in pages}})
            rows = [StandardRow.model_validate(item) for item in payload["rows"]]
            covered = {row.code for row in rows} | set(payload["excluded_codes"])
            if not candidates <= covered: raise ValueError("CANDIDATE_COVERAGE_NOT_CONFIRMED")
            for row in rows:
                if row.code not in candidates and not row.confirmation_note.strip():
                    raise ValueError("MANUAL_ADDITION_REQUIRES_REASON")
                if any(r.document_sha256 not in selected or r.page not in selected[r.document_sha256]
                       for r in row.source_regions): raise ValueError("SOURCE_PAGE_NOT_SELECTED")
            manifest = {"schema_version": "local-selected-pages-2", "source_digests": documents,
                "selected_pages": selected, "page_reviews": payload["page_reviews"],
                "scope_attested": payload["scope_attested"],
                "page_notes": payload["page_notes"], "candidate_codes": sorted(covered),
                "extracted_codes": sorted(candidates), "excluded_codes": payload["excluded_codes"],
                "row_reviews": {row.code: fingerprint(row) for row in rows}, "original_extractions": original}
            standard = ConfirmStandard(batch_id=payload["batch_id"], rows=rows,
                confirmed_codes=[row.code for row in rows], excluded_codes=payload["excluded_codes"],
                candidate_manifest_sha256=fingerprint(manifest))
            return self.audit.put_standard(standard.batch_id, standard.model_dump(mode="json"), manifest)
        if op == "confirm_binding":
            binding = ProductBinding.model_validate(payload)
            source, _ = self.audit.get_standard(binding.standard_id)
            if source["batch_id"] != binding.batch_id: raise ValueError("BATCH_MISMATCH")
            applicable = {r["code"] for r in source["rows"] if binding.channel.value in r["channels"]}
            if not set(binding.expected_codes) <= applicable: raise ValueError("BINDING_OUTSIDE_CONFIRMED_STANDARD")
            return self.audit.put_binding(binding.model_dump(mode="json"))
        if op == "preflight":
            request = PreflightRequest.model_validate(payload | {"device_id": self.device_id})
            if request.action != Action.INSPECT or request.control_level != ControlLevel.READ_ONLY:
                raise ValueError("POST_LISTING_INSPECTION_ONLY")
            standard, manifest = self.audit.get_standard(request.standard_id)
            binding_data = self.audit.get_binding(request.binding_id)
            if binding_data["standard_id"] != request.standard_id: raise ValueError("BINDING_STANDARD_MISMATCH")
            for digest in manifest["source_digests"]: self.local_pdf(digest)
            binding = ProductBinding.model_validate(binding_data)
            result = verify([StandardRow.model_validate(r) for r in standard["rows"]], binding,
                            request.snapshot, request.action)
            return self.audit.put_run(request.model_dump(mode="json"), result.model_dump(mode="json"))
        if op == "get_coverage":
            batch = payload.get("batch_id")
            if not isinstance(batch, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,160}", batch):
                raise ValueError("INVALID_BATCH_ID")
            return self.audit.coverage(batch)
        if op == "workspace":
            record = self.audit.db.execute("SELECT * FROM standards ORDER BY at DESC LIMIT 1").fetchone()
            if record is None: return {"standard": None, "run": None}
            run = self.audit.db.execute("SELECT * FROM batch_runs WHERE standard_id=? ORDER BY at DESC LIMIT 1", (record["id"],)).fetchone()
            return {"standard": {"standard_id": record["id"], "content_hash": fingerprint(json.loads(record["content"])), "content": json.loads(record["content"]), "manifest": json.loads(record["manifest"])},
                "run": {"run_id": run["id"], "result": json.loads(run["result"])} if run else None}
        if op == "confirm_batch_standard":
            if set(payload) != {"batch_id", "documents", "selected_pages", "viewed_pages", "rows", "excluded_codes", "table_confirmed", "scope_attested"} or \
                    payload["table_confirmed"] is not True or payload["scope_attested"] is not True:
                raise ValueError("BATCH_TABLE_CONFIRMATION_REQUIRED")
            documents, selected = payload["documents"], payload["selected_pages"]
            if not isinstance(documents, list) or not documents or len(set(documents)) != len(documents) or \
                    not isinstance(selected, dict) or set(selected) != set(documents): raise ValueError("INVALID_SOURCE_DOCUMENTS")
            candidates, original = set(), []
            for digest in documents:
                extracted = extract_pdf(self.local_pdf(digest));pages = selected[digest]
                if not isinstance(pages, list) or not pages or any(type(n) is not int for n in pages) or \
                        sorted(set(pages)) != pages or pages[0] < 1 or pages[-1] > extracted.page_count: raise ValueError("INVALID_SELECTED_PAGES")
                candidates.update(c.code for c in extracted.candidates if c.regions[0].page in pages)
                original.append({"document_sha256": digest, "selected_pages": pages,
                    "markdown_sha256": {str(p): hashlib.sha256(page_markdown(self.local_pdf(digest), p).encode()).hexdigest() for p in pages}})
            rows = [StandardRow.model_validate(item) for item in payload["rows"]]
            covered = {r.code for r in rows} | set(payload["excluded_codes"])
            if not candidates <= covered: raise ValueError("CANDIDATE_COVERAGE_NOT_CONFIRMED")
            for row in rows:
                if not row.confirmation_note.strip(): raise ValueError("BATCH_CONFIRMATION_NOTE_REQUIRED")
                if any(r.document_sha256 not in selected or r.page not in selected[r.document_sha256] for r in row.source_regions): raise ValueError("SOURCE_PAGE_NOT_SELECTED")
            viewed = payload["viewed_pages"]
            if not isinstance(viewed, dict) or set(viewed)!=set(selected) or any(not isinstance(v,list) or sorted(v)!=selected[d] for d,v in viewed.items()):
                raise ValueError("INVALID_VIEWED_PAGES")
            manifest = {"schema_version":"batch-table-1", "confirmation_mode":"batch_table", "source_digests":documents,
                "selected_pages":selected, "viewed_pages":viewed, "table_confirmed":True, "scope_attested":True,
                "extracted_codes":sorted(candidates), "excluded_codes":payload["excluded_codes"], "original_extractions":original,
                "row_reviews":{r.code:fingerprint(r) for r in rows}}
            standard = ConfirmStandard(batch_id=payload["batch_id"],rows=rows,confirmed_codes=[r.code for r in rows],
                excluded_codes=payload["excluded_codes"],candidate_manifest_sha256=fingerprint(manifest))
            return self.audit.put_standard(standard.batch_id,standard.model_dump(mode="json"),manifest)
        if op == "p4_standard_digest":
            if set(payload) != {"standard_id"}: raise ValueError("INVALID_P4_STANDARD_REQUEST")
            standard, manifest = self.audit.get_standard(payload["standard_id"])
            for digest in manifest["source_digests"]: self.local_pdf(digest)
            return {"standard_id":payload["standard_id"],"p4_standard_sha256":fingerprint(standard["rows"])}
        if op == "p4_prepare_archive":
            if set(payload) != {"standard_id", "task_id", "standard_sha256"}:
                raise ValueError("INVALID_P4_STANDARD_REQUEST")
            standard, manifest = self.audit.get_standard(payload["standard_id"])
            for digest in manifest["source_digests"]: self.local_pdf(digest)
            return freeze_standard(self.home, payload["task_id"], payload["standard_id"],
                                   standard, manifest, payload["standard_sha256"])
        if op == "inspect_batch":
            if set(payload) - {"archive_task_id"} != {"standard_id", "captures"}: raise ValueError("INVALID_BATCH_REQUEST")
            standard, manifest = self.audit.get_standard(payload["standard_id"])
            for digest in manifest["source_digests"]: self.local_pdf(digest)
            if not isinstance(payload["captures"],list) or len(payload["captures"])>2: raise ValueError("INVALID_BATCH_CAPTURES")
            self.audit.append("batch.started", {"standard_id":payload["standard_id"]})
            try:
                captures = [Catalogue.model_validate(c) for c in payload["captures"]]
                result = verify_batch([StandardRow.model_validate(r) for r in standard["rows"]],captures)
                evidence = [c.model_dump(mode="json") for c in captures]
                saved = self.audit.put_batch({"standard_id":payload["standard_id"],"captures":evidence},result)
            except Exception:
                self.audit.append("batch.failed", {"standard_id":payload["standard_id"],"reason":"INVALID_OR_INCOMPLETE_BATCH_EVIDENCE"});raise
            if "archive_task_id" in payload:
                try:
                    saved["p4_archive_manifest_sha256"] = save_batch(self.home, payload["archive_task_id"],
                                                                       payload["standard_id"], standard, evidence, saved)
                except (OSError, KeyError, ValueError, TypeError):
                    saved["p4_archive_error"] = "ARCHIVE_LOCAL_EVIDENCE_UNAVAILABLE"
            return {**saved,"p4_standard_sha256":fingerprint(standard["rows"])}
        if op == "export_batch":
            identifier = payload.get("run_id")
            if not isinstance(identifier,str) or not re.fullmatch(r"[a-f0-9]{32}",identifier): raise ValueError("INVALID_RUN_ID")
            record = self.audit.db.execute("SELECT * FROM batch_runs WHERE id=?",(identifier,)).fetchone()
            if record is None: raise ValueError("BATCH_RUN_NOT_FOUND")
            std, _ = self.audit.get_standard(record["standard_id"], require_active=False)
            html, csv = render_report(std["batch_id"], identifier, record["standard_id"], record["at"], json.loads(record["result"]))
            folder = self.home / "exports";folder.mkdir(exist_ok=True)
            prefix = identifier+"-"+uuid.uuid4().hex
            files = {}
            for extension,raw in [("html",html),("csv",csv)]:
                target = folder/(prefix+"."+extension)
                with target.open("xb") as f: f.write(raw);f.flush();os.fsync(f.fileno())
                files[extension] = {"path":str(target),"sha256":hashlib.sha256(raw).hexdigest()}
            self.audit.append("batch.exported", {"run_id":identifier,"files":files})
            archive = self.audit.export_batch(identifier)
            archive["evidence"] = [{"sha256":p.stem,"intact":hashlib.sha256(p.read_bytes()).hexdigest()==p.stem} for p in self.evidence.glob("*.pdf")]
            raw = canonical(archive);target = folder/(prefix+".json")
            with target.open("xb") as f: f.write(raw);f.flush();os.fsync(f.fileno())
            files["json"] = {"path":str(target),"sha256":hashlib.sha256(raw).hexdigest()}
            return {"files":files,"storage":"local","chain_valid":archive["chain"]["valid"]}
        if op == "export_run":
            run_id = payload.get("run_id")
            if not isinstance(run_id, str) or not re.fullmatch(r"[a-f0-9]{32}", run_id):
                raise ValueError("INVALID_RUN_ID")
            archive = self.audit.export(run_id)
            archive["evidence"] = [{"sha256": p.stem, "intact": hashlib.sha256(p.read_bytes()).hexdigest() == p.stem}
                                   for p in self.evidence.glob("*.pdf")]
            target_dir = self.home / "exports"
            target_dir.mkdir(exist_ok=True)
            target = target_dir / (run_id + "-" + uuid.uuid4().hex + ".json")
            raw = canonical(archive)
            with target.open("xb") as file:
                file.write(raw)
                file.flush()
                os.fsync(file.fileno())
            return {"path": str(target), "sha256": hashlib.sha256(raw).hexdigest(),
                    "bytes": len(raw), "chain_valid": archive["chain"]["valid"], "storage": "local"}
        raise ValueError("UNSUPPORTED_OPERATION")

    def close(self):
        for item in self.imports.values(): item["path"].unlink(missing_ok=True)
        self.audit.close()


def read_message(stream):
    header = stream.read(4)
    if not header: return None
    if len(header) != 4: raise ValueError("TRUNCATED_HEADER")
    size = struct.unpack("<I", header)[0]
    if not 1 <= size <= MAX_REQUEST: raise ValueError("MESSAGE_SIZE_LIMIT")
    payload = stream.read(size)
    if len(payload) != size: raise ValueError("TRUNCATED_MESSAGE")
    return json.loads(payload)


def write_message(stream, value):
    raw = canonical(value)
    if len(raw) > MAX_RESPONSE: raw = canonical({"ok": False, "error": "RESPONSE_SIZE_LIMIT"})
    stream.write(struct.pack("<I", len(raw)) + raw)
    stream.flush()


def main():
    if len(sys.argv)==2 and sys.argv[1]=="--audit-status":
        result=inspect_home(default_home());print(json.dumps(result,ensure_ascii=True))
        raise SystemExit(0 if result["valid"] else 2)
    if len(sys.argv)==3 and sys.argv[1]=="--backup-audit":
        try:result=backup_home(default_home(),Path(sys.argv[2]))
        except (OSError,ValueError,sqlite3.Error) as error:result={"valid":False,"reason":str(error)}
        print(json.dumps(result,ensure_ascii=True));raise SystemExit(0 if result["valid"] else 2)
    if len(sys.argv) == 3 and sys.argv[1] == "--verify-export":
        from .verify_export import verify_export
        try:
            result = verify_export(json.loads(Path(sys.argv[2]).read_text(encoding="utf-8-sig")))
        except (OSError, ValueError):
            result = {"valid": False, "reason": "UNREADABLE_EXPORT"}
        print(json.dumps(result, ensure_ascii=False))
        raise SystemExit(0 if result["valid"] else 2)
    protocol = os.fdopen(os.dup(sys.stdout.fileno()), "wb", buffering=0)
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    if os.name == "nt":
        import msvcrt
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(protocol.fileno(), os.O_BINARY)
    home = default_home()
    service = None
    try:
        service = NativeService(home, sys.argv[1] if len(sys.argv) > 1 else "")
        while (message := read_message(sys.stdin.buffer)) is not None:
            request_id = message.get("id") if isinstance(message, dict) else None
            try: response = {"id": request_id, "ok": True, "result": service.handle(message)}
            except (ValueError, ValidationError) as error:
                reason = str(error)
                response = {"id": request_id, "ok": False,
                    "error": reason if re.fullmatch(r"[A-Z0-9_]{1,100}", reason) else "INVALID_OR_UNSUPPORTED_DATA"}
            except Exception:
                response = {"id": request_id, "ok": False, "error": "LOCAL_OPERATION_FAILED"}
            write_message(protocol, response)
    except Exception:
        write_message(protocol, {"ok": False, "error": "NATIVE_HOST_UNAVAILABLE"})
    finally:
        if service: service.close()
        protocol.close()


if __name__ == "__main__": main()
