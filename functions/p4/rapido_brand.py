"""Validate merchant catalog filters against the selected item identities."""


def brand_counts(selection, evidence):
    if not selection or not isinstance(evidence, dict):
        return None
    try:
        filters = evidence["filters"]
        if (len(filters) != 3 or filters[0] != "190" or len(set(filters)) != 3 or
                not all(isinstance(x, str) and x.isascii() and x.isdigit() and int(x) > 0 for x in filters)):
            return None
        rows = {r["id"]: r["code"] for r in selection["rows"]}
        stats = evidence["stats"]
        if (len(rows) != selection["count"] or len(stats) != 4
                or not all(isinstance(v, str) and v.strip() for v in rows.values())):
            return None
        counts = []
        sampled = set()
        for idx, (item, expected) in enumerate(zip(stats, ["0", *filters])):
            count = item["count"]
            sample = item["sample"]
            if (item["brand"] != expected or type(count) is not int or not 0 <= count <= len(rows)
                    or len(sample) != min(15, count)):
                return None
            ids = {r["id"] for r in sample}
            if len(ids) != len(sample) or any(rows[r["id"]] != r["code"] for r in sample):
                return None
            if idx:
                if ids & sampled:
                    return None
                sampled.update(ids)
            counts.append(count)
        total, rapido, beanpole, sport = counts
        unknown = total - sum(counts[1:])
        if total != len(rows) or unknown < 0:
            return None
        # The full count comes from a filtered catalog search. Beyond its returned
        # page that is an aggregate, not proof of each individual assignment.
        matched = {name: [row["code"].strip() for row in group["sample"]]
                   for name, group in zip(("rapido", "beanpole", "sport"), stats[1:])}
        return dict(rapido=rapido, beanpole=beanpole, sport=sport, unknown=unknown,
                    verified=unknown == 0 and sampled == rows.keys(), matched=matched)
    except (KeyError, IndexError, ValueError, TypeError):
        return None
