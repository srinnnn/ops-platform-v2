"""Role assignments for separate Chrome profiles; never carries browser credentials."""

SCOPES = {"combined", "merchant", "buyer"}
MODULES = {"combined": {"coupon", "stock", "price"}, "merchant": {"coupon", "stock", "price", "gift"}, "buyer": {"price"}}


def required_roles(plan):
    modules = set(plan["modules"])
    if plan.get("collector_mode") == "seller":
        return ["merchant"] if modules & MODULES["merchant"] else []
    if plan.get("collector_mode", "single") == "single":
        return ["combined"] if modules & MODULES["combined"] else []
    return [role for role in ("merchant", "buyer") if modules & MODULES[role]]


def refresh_summary(run):
    states = list(run["collectors"].values())
    if not states:
        return
    connections = {s["connection"] for s in states}
    run["connection"] = "LOST" if "LOST" in connections else "CONNECTED" if connections == {"CONNECTED"} else "WAITING"
    if run["auto_collection"] == "NOT_REQUESTED":
        return
    automatic = {s["auto_collection"] for s in states}
    run["auto_collection"] = ("FAILED" if "FAILED" in automatic else "COMPLETED" if automatic == {"COMPLETED"}
                              else "WAITING_LOGIN" if "WAITING_LOGIN" in automatic else "RUNNING" if automatic & {"RUNNING", "COMPLETED"} else "QUEUED")
    errors = [f"{role}: {state['auto_error']}" for role, state in run["collectors"].items() if state.get("auto_error")]
    if errors:
        run["auto_error"] = "；".join(errors)
