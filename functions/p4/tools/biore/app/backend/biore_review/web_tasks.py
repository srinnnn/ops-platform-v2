"""Start the existing collection engine once for a verified P4 web assignment."""
import re
from uuid import NAMESPACE_URL, uuid5

from .models import PlanInput
from .store import canonical, digest


def start_web_run(service, task_id, execution_id, standard_sha256, raw_plan):
    if not all(isinstance(s, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", s)
               for s in (task_id, execution_id)):
        raise ValueError("任务或执行标识无效")
    plan = PlanInput.model_validate(raw_plan)
    if not plan.artifact_ids or digest(canonical(plan.model_dump()).encode()) != standard_sha256:
        raise ValueError("网页任务的原表或规则摘要不匹配")
    # Deterministic local IDs let the employee process safely recover even
    # when it loses the HTTP response after the engine committed a new run.
    plan_id = uuid5(NAMESPACE_URL, f"p4/biore/plans/{task_id}").hex
    run_id = uuid5(NAMESPACE_URL, f"p4/biore/runs/{task_id}").hex
    store = service.store
    with store.lock:
        binding = {"task_id": task_id, "execution_id": execution_id, "standard_sha256": standard_sha256,
                   "plan_id": plan_id, "run_id": run_id}
        try:
            saved = store.get("web_assignment", task_id)
        except KeyError:
            store.put("web_assignment", task_id, binding, "WEB_ASSIGNMENT_BOUND")
        else:
            if saved != binding:
                raise ValueError("此任务已关联其他执行或冻结规则")
        try:
            current = service.plan_model(plan_id)
        except KeyError:
            service.plan(plan, identifier=plan_id)
        else:
            if current != plan:
                raise ValueError("本机计划与网页冻结规则不一致")
        try:
            run = store.get("run", run_id)
        except KeyError:
            run = service.start(plan_id, auto_collect=True, identifier=run_id)
        if run["plan_id"] != plan_id:
            raise ValueError("采集批次与冻结计划不一致")
        return binding
