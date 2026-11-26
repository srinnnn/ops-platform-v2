"""Read-only diagnostics and consistent, user-requested local backups."""
import getpass
import hashlib
import json
import os
import shutil
import sqlite3
from pathlib import Path

from . import __version__
from .local_audit import LocalAudit
from .models import fingerprint


def default_home():
    return Path(os.environ.get("LOCALAPPDATA",str(Path.home()))) / "RitualsPriceAudit"


def inspect_home(home):
    home=Path(home).resolve();db_path=home/"audit.sqlite3";marker=home/"audit-created.json"
    result={"version":__version__,"actor":getpass.getuser(),"home":str(home),"database":str(db_path),
        "exports":str(home/"exports"),"exists":db_path.is_file(),"valid":False,"event_count":0,"batch_count":0,"run_count":0}
    if not db_path.is_file():return {**result,"reason":"AUDIT_DATABASE_NOT_FOUND"}
    if not marker.is_file():return {**result,"reason":"AUDIT_MARKER_NOT_FOUND"}
    db=None
    try:
        audit_id=json.loads(marker.read_text(encoding="utf-8"))["audit_id"]
        db=sqlite3.connect(db_path.as_uri()+"?mode=ro",uri=True);db.row_factory=sqlite3.Row
        db.execute("BEGIN")
        if db.execute("PRAGMA quick_check").fetchone()[0]!="ok":return {**result,"reason":"DATABASE_CHECK_FAILED"}
        previous="0"*64;count=0
        for row in db.execute("SELECT * FROM events ORDER BY seq"):
            count+=1
            body={"audit_id":audit_id,"seq":row["seq"],"event_id":row["event_id"],"at":row["at"],
                "actor":row["actor"],"kind":row["kind"],"payload":json.loads(row["payload"]),"previous_hash":row["previous_hash"]}
            if row["seq"]!=count or row["previous_hash"]!=previous or fingerprint(body)!=row["content_hash"]:
                return {**result,"reason":"LOCAL_AUDIT_CHAIN_INVALID","event_count":count}
            previous=row["content_hash"]
        result.update(valid=True,event_count=count,batch_count=db.execute("SELECT COUNT(DISTINCT batch_id) FROM standards").fetchone()[0],
            run_count=db.execute("SELECT (SELECT COUNT(*) FROM batch_runs)+(SELECT COUNT(*) FROM runs)").fetchone()[0],tip_hash=previous)
        required={digest for row in db.execute("SELECT manifest FROM standards")
                  for digest in json.loads(row[0]).get("source_digests",[])}
        evidence={p.stem:p for p in (home/"evidence").glob("*.pdf")}
        if required-set(evidence):return {**result,"valid":False,"reason":"LOCAL_EVIDENCE_MISSING"}
        for digest,path in evidence.items():
            if hashlib.sha256(path.read_bytes()).hexdigest()!=digest:
                return {**result,"valid":False,"reason":"LOCAL_EVIDENCE_CHANGED"}
        result["pdf_count"]=len(evidence)
        return result
    except (OSError,ValueError,KeyError,sqlite3.Error):return {**result,"reason":"AUDIT_READ_FAILED"}
    finally:
        if db:db.close()


def backup_home(home,destination):
    home=Path(home).resolve();destination=Path(destination).resolve()
    if destination==home or destination.is_relative_to(home):raise ValueError("INVALID_BACKUP_DESTINATION")
    if not inspect_home(home)["valid"]:raise ValueError("AUDIT_NOT_READY_FOR_BACKUP")
    destination.mkdir(parents=True,exist_ok=False)
    audit=LocalAudit(home)
    try:
        audit.append("audit.backup_requested",{"destination":str(destination)})
        target_db=sqlite3.connect(destination/"audit.sqlite3")
        try:audit.db.backup(target_db)
        finally:target_db.close()
        for name in ("audit-created.json","client.json","native-host.json"):
            if (home/name).is_file():shutil.copy2(home/name,destination/name)
        evidence=destination/"evidence";evidence.mkdir()
        for source in (home/"evidence").glob("*.pdf"):
            target=evidence/source.name;shutil.copy2(source,target)
            if hashlib.sha256(target.read_bytes()).hexdigest()!=source.stem:raise ValueError("BACKUP_EVIDENCE_CHANGED")
        if (home/"exports").is_dir():shutil.copytree(home/"exports",destination/"exports")
        check=inspect_home(destination)
        if not check["valid"]:raise ValueError("BACKUP_CHECK_FAILED")
        manifest={"files":{str(p.relative_to(destination)).replace("\\","/"):hashlib.sha256(p.read_bytes()).hexdigest()
                           for p in sorted(destination.rglob("*")) if p.is_file()},"audit":check}
        (destination/"backup-manifest.json").write_text(json.dumps(manifest,ensure_ascii=False,indent=2),encoding="utf-8")
        audit.append("audit.backup_completed",{"destination":str(destination),"event_count":check["event_count"]})
        return {"valid":True,"destination":str(destination),"event_count":check["event_count"],"file_count":len(manifest["files"])}
    finally:audit.close()
